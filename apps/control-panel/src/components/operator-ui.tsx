import { type ButtonHTMLAttributes, type ReactNode, useEffect, useRef } from "react";

export type AlertType = "info" | "success" | "warning" | "error";

export function OperatorAlert({
  type = "info",
  title,
  description,
  className,
}: Readonly<{
  type?: AlertType;
  title: ReactNode;
  description?: ReactNode;
  className?: string;
}>) {
  const role = type === "error" || type === "warning" ? "alert" : "status";
  return (
    <div role={role} className={`op-alert op-alert--${type}${className ? ` ${className}` : ""}`}>
      <p className="op-alert__title">{title}</p>
      {description ? <div className="op-alert__desc">{description}</div> : null}
    </div>
  );
}

export function OperatorButton({
  variant = "default",
  danger = false,
  size = "default",
  block = false,
  loading = false,
  icon,
  type = "button",
  className,
  disabled,
  children,
  ...rest
}: Readonly<
  ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: "default" | "primary";
    danger?: boolean;
    size?: "default" | "small";
    block?: boolean;
    loading?: boolean;
    icon?: ReactNode;
  }
>) {
  const classes = [
    "op-btn",
    variant === "primary" ? "op-btn--primary" : "",
    danger ? "op-btn--danger" : "",
    size === "small" ? "op-btn--sm" : "",
    block ? "op-btn--block" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button type={type} className={classes} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {icon}
      {children}
    </button>
  );
}

export function OperatorCard({
  title,
  extra,
  size = "default",
  className,
  children,
}: Readonly<{
  title?: ReactNode;
  extra?: ReactNode;
  size?: "default" | "small";
  className?: string;
  children?: ReactNode;
}>) {
  return (
    <section className={`op-card${size === "small" ? " op-card--sm" : ""}${className ? ` ${className}` : ""}`}>
      {(title || extra) && (
        <header className="op-card__header">
          {title ? <h2 className="op-card__title">{title}</h2> : null}
          {extra}
        </header>
      )}
      {children}
    </section>
  );
}

export function OperatorTag({
  tone = "default",
  children,
}: Readonly<{
  tone?: "default" | "success" | "warning" | "error" | "info";
  children: ReactNode;
}>) {
  return <span className={`op-tag${tone !== "default" ? ` op-tag--${tone}` : ""}`}>{children}</span>;
}

export function OperatorDrawer({
  title,
  open,
  onClose,
  children,
}: Readonly<{
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}>) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  if (!open) return null;
  return (
    <dialog
      ref={dialogRef}
      className="op-dialog op-dialog--drawer"
      aria-label={title}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={event => {
        if (event.key === "Escape") onClose();
      }}
      onClick={event => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <div className="op-dialog__header">
        <h2 className="op-dialog__title">{title}</h2>
        <OperatorButton size="small" aria-label="إغلاق القائمة الجانبية" onClick={onClose}>
          إغلاق
        </OperatorButton>
      </div>
      <div className="op-dialog__body">{children}</div>
    </dialog>
  );
}

export function OperatorConfirmDialog({
  open,
  title,
  description,
  okText = "تأكيد",
  cancelText = "إلغاء",
  danger = false,
  loading = false,
  onConfirm,
  onCancel,
}: Readonly<{
  open: boolean;
  title: string;
  description?: ReactNode;
  okText?: string;
  cancelText?: string;
  danger?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}>) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  if (!open) return null;
  return (
    <dialog
      ref={dialogRef}
      className="op-dialog"
      aria-label={title}
      onCancel={event => {
        event.preventDefault();
        if (!loading) onCancel();
      }}
    >
      <div className="op-dialog__body">
        <h2 className="op-dialog__title">{title}</h2>
        {description ? <p className="op-text-secondary">{description}</p> : null}
        <div className="op-row">
          <OperatorButton variant="primary" danger={danger} loading={loading} onClick={onConfirm}>
            {okText}
          </OperatorButton>
          <OperatorButton disabled={loading} onClick={onCancel}>
            {cancelText}
          </OperatorButton>
        </div>
      </div>
    </dialog>
  );
}
