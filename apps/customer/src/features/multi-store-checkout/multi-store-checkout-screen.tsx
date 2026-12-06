import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { type CustomerCartDirectory, type CustomerCheckoutIntentReceipt, DshPublicError } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { cartDirectoryConfigured, readVerifiedCartDirectory, verifyCartDirectorySession } from "../cart/cart-directory-transport";
import MultiStoreComposition from "./multi-store-composition";

type Context = { after: string | undefined; actor: string | undefined; familyId: string | undefined };
type State =
  | { kind: "loading" | "hidden" | "signed-out" }
  | { kind: "unavailable"; context: Context }
  | { kind: "ready"; page: CustomerCartDirectory; after: string | undefined; familyId: string | undefined };

const SESSION_POLL_INTERVAL = 15_000;
const MAX_TIMER = 2_147_483_647;
const emptySelection: ReadonlyMap<string, CustomerCheckoutIntentReceipt> = new Map();

type ReadLease = {
  controller: AbortController;
  expiresAt: number;
  admitExpiry: (expiresAt: number) => boolean;
  schedule: (action: () => void, delay: number) => ReturnType<typeof setTimeout>;
  cancelTimer: (timer: ReturnType<typeof setTimeout>) => void;
};

function newReadLease(): ReadLease {
  const controller = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  controller.signal.addEventListener("abort", () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }, { once: true });
  return {
    controller,
    expiresAt: 0,
    admitExpiry: () => false,
    schedule(action, delay) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!controller.signal.aborted) action();
      }, delay);
      timers.add(timer);
      return timer;
    },
    cancelTimer(timer) {
      clearTimeout(timer);
      timers.delete(timer);
    },
  };
}

/** Cart directory and saved checkout attempts under the current verified DSH lease. */
export default function MultiStoreCheckoutScreen() {
  const { theme } = useMobileAppearance();
  const [state, setState] = useState<State>({ kind: "hidden" });
  const [selection, setSelection] = useState<{ actorId: string; familyId: string | undefined; expiresAt: number; receipts: ReadonlyMap<string, CustomerCheckoutIntentReceipt> } | null>(null);
  const current = useRef<State>({ kind: "hidden" });
  const active = useRef<ReadLease | null>(null);
  const focused = useRef(false);
  const foreground = useRef<() => boolean>(() => false);

  const publish = useCallback((next: State) => {
    current.current = next;
    setState(next);
  }, []);
  const stop = useCallback(() => {
    const previous = active.current;
    active.current = null;
    previous?.controller.abort();
  }, []);
  const conceal = useCallback(() => {
    stop();
    setSelection(null);
    publish({ kind: "hidden" });
  }, [publish, stop]);

  const load = useCallback((after?: string, actor?: string, selectionExpiry?: number, familyId?: string) => {
    if (!focused.current || !foreground.current()) {
      conceal();
      return;
    }
    stop();
    if (actor === undefined) setSelection(null);
    const lease = newReadLease();
    const signal = lease.controller.signal;
    active.current = lease;
    publish({ kind: "loading" });
    let context: Context = { after, actor, familyId };

    function ownsLease() {
      return active.current === lease && !signal.aborted;
    }
    function canPublish() {
      if (!ownsLease()) return false;
      if (!focused.current || !foreground.current()) {
        conceal();
        return false;
      }
      return true;
    }
    function end(next: State) {
      if (ownsLease()) {
        stop();
        publish(next);
      }
    }
    const unavailable = () => end({ kind: "unavailable", context });
    const expired = () => {
      if (!ownsLease()) return;
      setSelection(null);
      end({ kind: "signed-out" });
    };
    function reject(error: unknown) {
      if (!canPublish()) return;
      if (error instanceof DshPublicError && error.status === 401) expired();
      else unavailable();
    }

    void readVerifiedCartDirectory(signal, after, actor, familyId).then(result => {
      if (!canPublish()) return;
      if (actor !== undefined && (result.value.actorId !== actor || result.familyId !== familyId)) {
        expired();
        return;
      }
      context = { after, actor: result.value.actorId, familyId: result.familyId };
      if (!Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now()) {
        expired();
        return;
      }
      if (selectionExpiry !== undefined && selectionExpiry <= Date.now()) setSelection(null);
      lease.expiresAt = selectionExpiry !== undefined && selectionExpiry > Date.now()
        ? Math.min(result.expiresAt, selectionExpiry) : result.expiresAt;
      lease.admitExpiry = expiresAt => {
        if (!canPublish()) return false;
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) { expired(); return false; }
        lease.expiresAt = Math.min(lease.expiresAt, expiresAt);
        armExpiry();
        return ownsLease();
      };
      publish({ kind: "ready", page: result.value, after, familyId: result.familyId });

      // Keep every timer and pending operation under the same cancellable
      // lease. A shorter verified grant can reduce, never extend, visibility.
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      function armExpiry() {
        if (expiryTimer !== undefined) lease.cancelTimer(expiryTimer);
        if (!canPublish()) return;
        const remaining = lease.expiresAt - Date.now();
        if (remaining <= 0) {
          expired();
          return;
        }
        expiryTimer = lease.schedule(armExpiry, Math.min(MAX_TIMER, remaining));
      }
      function poll() {
        if (!canPublish()) return;
        if (lease.expiresAt <= Date.now()) {
          expired();
          return;
        }
        void verifyCartDirectorySession(signal, result.value.actorId, result.familyId).then(session => {
          if (!canPublish()) return;
          const until = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
          if (session.actorId !== result.value.actorId || session.role !== "customer" ||
              until === null || until <= Date.now()) {
            expired();
            return;
          }
          if (lease.admitExpiry(until)) lease.schedule(poll, SESSION_POLL_INTERVAL);
        }).catch(reject);
      }
      armExpiry();
      if (ownsLease()) lease.schedule(poll, SESSION_POLL_INTERVAL);
    }).catch(reject);
  }, [conceal, publish, stop]);

  const resume = useCallback(() => {
    if (cartDirectoryConfigured && focused.current && foreground.current() && !active.current) load();
  }, [load]);

  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, isForeground => {
    focused.current = true;
    foreground.current = isForeground;
    return {
      sync: resume,
      hide: conceal,
      stop: () => {
        focused.current = false;
        foreground.current = () => false;
        conceal();
      },
    };
  }), [conceal, resume]));

  function currentReady() {
    const lease = active.current;
    return state.kind === "ready" && current.current === state && focused.current && foreground.current() &&
      lease !== null && !lease.controller.signal.aborted && lease.expiresAt > Date.now();
  }
  function next() {
    if (state.kind === "ready" && currentReady() && state.page.nextCursor) {
      load(state.page.nextCursor, state.page.actorId, selection?.expiresAt, state.familyId);
    }
  }
  function restart() {
    if (state.kind === "ready" && currentReady()) load(undefined, state.page.actorId, selection?.expiresAt, state.familyId);
  }
  function retry() {
    if (state.kind === "unavailable" && current.current === state) {
      load(state.context.after, state.context.actor, selection?.expiresAt, state.context.familyId);
    }
  }

  const button = { minHeight: 44, padding: 12, borderRadius: 10,
    backgroundColor: theme.actionSoft, justifyContent: "center" as const };
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ gap: 16, padding: 20, maxWidth: 720, width: "100%", alignSelf: "center" }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>سلال التسوق المحفوظة</Text>
        <Text style={{ color: theme.colorSecondary }}>راجع سلة كل متجر على حدة.</Text>
        {!cartDirectoryConfigured ? (
          <Text testID="cart-directory-device-unavailable" accessibilityRole="alert" style={{ color: theme.color }}>
            عرض السلال المحفوظة غير متاح في إعداد هذا التطبيق على الجهاز الحالي.
          </Text>
        ) : state.kind === "ready" ? <>
          {state.page.carts.length === 0 ? <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>لا توجد سلال محفوظة في هذه الصفحة.</Text> : null}
          <MultiStoreComposition page={state.page} familyId={state.familyId} current={currentReady}
            selected={selection?.actorId === state.page.actorId && selection.familyId === state.familyId && selection.expiresAt > Date.now()
              ? selection.receipts : emptySelection}
            onSelect={receipts => {
              const lease = active.current;
              if (lease && currentReady()) {
                setSelection({ actorId: state.page.actorId, familyId: state.familyId, receipts, expiresAt: lease.expiresAt });
              }
            }}
            admitExpiry={expiresAt => currentReady() && active.current?.admitExpiry(expiresAt) === true}
            onSignedOut={() => { if (currentReady()) { stop(); setSelection(null); publish({ kind: "signed-out" }); } }} />
          {state.page.nextCursor ? <Pressable accessibilityRole="button" onPress={next} style={button}><Text style={{ color: theme.interactiveText }}>المزيد من السلال</Text></Pressable> : null}
          {state.after ? <Pressable accessibilityRole="button" onPress={restart} style={button}><Text style={{ color: theme.interactiveText }}>العودة إلى البداية</Text></Pressable> : null}
        </> : state.kind === "signed-out" ? <Link href={{ pathname: "/login", params: { returnTo: "/multi-store-checkout" } }} style={{ color: theme.interactiveText }}>سجّل الدخول لعرض سلالك</Link>
          : state.kind === "unavailable" ? <>
            <Text accessibilityRole="alert" style={{ color: theme.color }}>تعذر التحقق من السلال.</Text>
            <Pressable accessibilityRole="button" onPress={retry} style={button}><Text style={{ color: theme.interactiveText }}>إعادة المحاولة</Text></Pressable>
          </> : <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق من السلال.</Text>}
        <Text testID="checkout-confirmation-unavailable" style={{ color: theme.colorSecondary }}>تأكيد الطلب من عدة متاجر والدفع الموحّد غير متاحين حاليًا.</Text>
        <Link href="/stores" style={{ color: theme.interactiveText }}>متابعة تصفح المتاجر</Link>
      </ScrollView>
    </SafeAreaView>
  );
}
