package notifications

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

const (
	DefaultExpoPushEndpoint = "https://exp.host/--/api/v2/push/send"
	maxPushResponseBytes    = 16384
)

type PushDeliveryStatus string

const (
	PushDelivered           PushDeliveryStatus = "DELIVERED"
	PushDeviceNotRegistered PushDeliveryStatus = "DEVICE_NOT_REGISTERED"
	PushTransientError      PushDeliveryStatus = "TRANSIENT_ERROR"
	PushRejected            PushDeliveryStatus = "REJECTED"
	PushUnconfirmed         PushDeliveryStatus = "UNCONFIRMED"
)

// NotificationIntent is a DSH-owned business notification intent.
// External push providers are delivery transports only, never business owners.
type NotificationIntent struct {
	IntentID string
	ActorID  string
	Role     string
	Kind     string
	Title    string
	Body     string
}

func validPushRole(role string) bool {
	return role == "customer" || role == "merchant" || role == "captain"
}

func validPushText(value string, maxRunes int) bool {
	if !utf8.ValidString(value) || strings.TrimSpace(value) == "" || strings.TrimSpace(value) != value {
		return false
	}
	if strings.ContainsFunc(value, unicode.IsControl) {
		return false
	}
	count := utf8.RuneCountInString(value)
	return count >= 1 && count <= maxRunes
}

func validNotificationIntent(intent NotificationIntent) bool {
	return validPushDeviceID(intent.IntentID) &&
		identityaccess.ValidActorID(intent.ActorID) &&
		validPushRole(intent.Role) &&
		validPushText(intent.Kind, 64) &&
		validPushText(intent.Title, 120) &&
		validPushText(intent.Body, 400)
}

type PushDeliveryStore interface {
	ListActivePushDevices(ctx context.Context, actorID, role string) ([]ActivePushDevice, error)
	RevokeStalePushToken(ctx context.Context, actorID, role, deviceID, provider, pushToken string) (bool, error)
}

type PushProviderResult struct {
	Status   PushDeliveryStatus
	TicketID string
}

type PushProviderSender interface {
	Send(ctx context.Context, device ActivePushDevice, intent NotificationIntent) (PushProviderResult, error)
}

type PushDeliveryOutcome struct {
	IntentID          string
	ActorID           string
	Role              string
	DeviceID          string
	Provider          string
	Status            PushDeliveryStatus
	ProviderTicketID  string
	RevokedStaleToken bool
}

// PushDeliveryReport records external delivery outcomes independently of Inbox
// read state. InboxReadAffected is always false.
type PushDeliveryReport struct {
	IntentID          string
	Outcomes          []PushDeliveryOutcome
	InboxReadAffected bool
}

// ListActivePushDevices returns all active (unrevoked) push bindings for a verified actor+role.
func (r *Repository) ListActivePushDevices(ctx context.Context, actorID, role string) ([]ActivePushDevice, error) {
	if !identityaccess.ValidActorID(actorID) || !validPushRole(role) {
		return nil, ErrInvalid
	}
	if r == nil || r.db == nil {
		return nil, ErrUnavailable
	}
	rows, err := r.db.QueryContext(ctx, fmt.Sprintf(listActivePushDevicesSQL, r.schema), actorID, role)
	if err != nil {
		return nil, ErrUnavailable
	}
	defer rows.Close()

	var devices []ActivePushDevice
	for rows.Next() {
		var d ActivePushDevice
		d.ActorID = actorID
		d.Role = role
		if err := rows.Scan(&d.DeviceID, &d.Platform, &d.Provider, &d.PushToken); err != nil {
			return nil, ErrUnavailable
		}
		if validPushDeviceInput(PushDeviceInput{
			DeviceID:  d.DeviceID,
			Platform:  d.Platform,
			Provider:  d.Provider,
			PushToken: d.PushToken,
		}) {
			devices = append(devices, d)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, ErrUnavailable
	}
	return devices, nil
}

// RevokeStalePushToken revokes a specific active token binding when the external
// provider reports DeviceNotRegistered, without disturbing a concurrently rotated token.
func (r *Repository) RevokeStalePushToken(ctx context.Context, actorID, role, deviceID, provider, pushToken string) (bool, error) {
	if !identityaccess.ValidActorID(actorID) || !validPushRole(role) || !validPushDeviceID(deviceID) ||
		(provider != "expo" && provider != "fcm") || !validPushToken(provider, pushToken) {
		return false, ErrInvalid
	}
	if r == nil || r.db == nil {
		return false, ErrUnavailable
	}
	res, err := r.db.ExecContext(ctx, fmt.Sprintf(revokeStalePushTokenSQL, r.schema),
		actorID, role, deviceID, provider, pushToken)
	if err != nil {
		return false, ErrUnavailable
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return false, ErrUnavailable
	}
	return affected > 0, nil
}

// ExpoPushSender delivers remote push notifications through the Expo Push API.
type ExpoPushSender struct {
	Endpoint    string
	AccessToken string
	Client      *http.Client
}

func NewExpoPushSender(endpoint, accessToken string) *ExpoPushSender {
	if endpoint == "" {
		endpoint = DefaultExpoPushEndpoint
	}
	return &ExpoPushSender{
		Endpoint:    endpoint,
		AccessToken: accessToken,
		Client: &http.Client{
			Timeout: 5 * time.Second,
			Transport: &http.Transport{
				DisableCompression: true,
			},
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

type expoPushMessage struct {
	To    string            `json:"to"`
	Title string            `json:"title"`
	Body  string            `json:"body"`
	Sound string            `json:"sound,omitempty"`
	Data  map[string]string `json:"data,omitempty"`
}

type expoPushTicket struct {
	Status  string `json:"status"`
	ID      string `json:"id"`
	Message string `json:"message"`
	Details *struct {
		Error string `json:"error"`
	} `json:"details"`
}

func classifyExpoTicket(ticket expoPushTicket) PushProviderResult {
	switch ticket.Status {
	case "ok":
		if strings.TrimSpace(ticket.ID) == "" {
			return PushProviderResult{Status: PushUnconfirmed}
		}
		return PushProviderResult{Status: PushDelivered, TicketID: ticket.ID}
	case "error":
		if ticket.Details != nil {
			switch ticket.Details.Error {
			case "DeviceNotRegistered":
				return PushProviderResult{Status: PushDeviceNotRegistered}
			case "MessageRateExceeded", "ProviderError":
				return PushProviderResult{Status: PushTransientError}
			}
		}
		return PushProviderResult{Status: PushRejected}
	default:
		return PushProviderResult{Status: PushUnconfirmed}
	}
}

func (s *ExpoPushSender) Send(ctx context.Context, device ActivePushDevice, intent NotificationIntent) (PushProviderResult, error) {
	if s == nil || s.Endpoint == "" || device.Provider != "expo" || !validPushToken("expo", device.PushToken) {
		return PushProviderResult{Status: PushRejected}, ErrInvalid
	}
	client := s.Client
	if client == nil {
		client = NewExpoPushSender(s.Endpoint, s.AccessToken).Client
	}
	payload, err := json.Marshal(expoPushMessage{
		To:    device.PushToken,
		Title: intent.Title,
		Body:  intent.Body,
		Sound: "default",
		Data: map[string]string{
			"intentId": intent.IntentID,
			"kind":     intent.Kind,
		},
	})
	if err != nil {
		return PushProviderResult{Status: PushRejected}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.Endpoint, bytes.NewReader(payload))
	if err != nil {
		return PushProviderResult{Status: PushRejected}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if s.AccessToken != "" {
		req.Header.Set("Authorization", "Bearer "+s.AccessToken)
	}

	resp, err := client.Do(req)
	if err != nil {
		return PushProviderResult{Status: PushTransientError}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
		return PushProviderResult{Status: PushTransientError}, nil
	}
	if resp.StatusCode != http.StatusOK {
		return PushProviderResult{Status: PushRejected}, nil
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxPushResponseBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxPushResponseBytes {
		return PushProviderResult{Status: PushUnconfirmed}, nil
	}

	// Expo returns {"data": {...}} for a single message or {"data": [{...}]} for batch.
	var single struct {
		Data expoPushTicket `json:"data"`
	}
	if json.Unmarshal(raw, &single) == nil && single.Data.Status != "" {
		return classifyExpoTicket(single.Data), nil
	}
	var batch struct {
		Data []expoPushTicket `json:"data"`
	}
	if json.Unmarshal(raw, &batch) == nil && len(batch.Data) == 1 && batch.Data[0].Status != "" {
		return classifyExpoTicket(batch.Data[0]), nil
	}
	return PushProviderResult{Status: PushUnconfirmed}, nil
}

// PushDispatcher orchestrates DSH notification intent delivery to authorized
// active push installations with per-intent deduplication and stale-token revocation.
type PushDispatcher struct {
	store   PushDeliveryStore
	senders map[string]PushProviderSender

	mu        sync.Mutex
	delivered map[string]string // "intentID|deviceID" -> providerTicketID
}

func NewPushDispatcher(store PushDeliveryStore, senders map[string]PushProviderSender) *PushDispatcher {
	copied := make(map[string]PushProviderSender, len(senders))
	for k, v := range senders {
		if v != nil {
			copied[k] = v
		}
	}
	return &PushDispatcher{
		store:     store,
		senders:   copied,
		delivered: make(map[string]string),
	}
}

func (d *PushDispatcher) Dispatch(ctx context.Context, intent NotificationIntent) (PushDeliveryReport, error) {
	if !validNotificationIntent(intent) {
		return PushDeliveryReport{}, ErrInvalid
	}
	if d == nil || d.store == nil {
		return PushDeliveryReport{}, ErrUnavailable
	}
	devices, err := d.store.ListActivePushDevices(ctx, intent.ActorID, intent.Role)
	if err != nil {
		return PushDeliveryReport{}, err
	}

	report := PushDeliveryReport{
		IntentID:          intent.IntentID,
		Outcomes:          make([]PushDeliveryOutcome, 0, len(devices)),
		InboxReadAffected: false,
	}

	for _, device := range devices {
		if device.ActorID != intent.ActorID || device.Role != intent.Role {
			continue
		}
		dedupeKey := intent.IntentID + "|" + device.DeviceID
		d.mu.Lock()
		prevTicket, alreadyDelivered := d.delivered[dedupeKey]
		d.mu.Unlock()
		if alreadyDelivered {
			report.Outcomes = append(report.Outcomes, PushDeliveryOutcome{
				IntentID:         intent.IntentID,
				ActorID:          intent.ActorID,
				Role:             intent.Role,
				DeviceID:         device.DeviceID,
				Provider:         device.Provider,
				Status:           PushDelivered,
				ProviderTicketID: prevTicket,
			})
			continue
		}

		sender, ok := d.senders[device.Provider]
		if !ok {
			report.Outcomes = append(report.Outcomes, PushDeliveryOutcome{
				IntentID: intent.IntentID,
				ActorID:  intent.ActorID,
				Role:     intent.Role,
				DeviceID: device.DeviceID,
				Provider: device.Provider,
				Status:   PushUnconfirmed,
			})
			continue
		}

		res, sendErr := sender.Send(ctx, device, intent)
		status := res.Status
		if status == "" {
			if errors.Is(sendErr, ErrInvalid) {
				status = PushRejected
			} else {
				status = PushTransientError
			}
		}

		outcome := PushDeliveryOutcome{
			IntentID:         intent.IntentID,
			ActorID:          intent.ActorID,
			Role:             intent.Role,
			DeviceID:         device.DeviceID,
			Provider:         device.Provider,
			Status:           status,
			ProviderTicketID: res.TicketID,
		}

		if status == PushDelivered {
			d.mu.Lock()
			d.delivered[dedupeKey] = res.TicketID
			d.mu.Unlock()
		} else if status == PushDeviceNotRegistered {
			revoked, revErr := d.store.RevokeStalePushToken(ctx, device.ActorID, device.Role, device.DeviceID, device.Provider, device.PushToken)
			if revErr == nil && revoked {
				outcome.RevokedStaleToken = true
			}
		}

		report.Outcomes = append(report.Outcomes, outcome)
	}

	return report, nil
}
