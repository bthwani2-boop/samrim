export class WltReadError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("WLT wallet read unavailable");
    this.name = "WltReadError";
    this.status = status;
  }
}

type Outcome = "NOT_SENT" | "REJECTED" | "UNCONFIRMED";

export class WltDecisionError extends Error {
  constructor(readonly outcome: Outcome, readonly status: number) {
    super(outcome === "UNCONFIRMED"
      ? "Agreement decision unconfirmed; reconcile the same operation and payload"
      : "Agreement decision not admitted");
    this.name = "WltDecisionError";
  }
}

export class WltProposalError extends Error {
  constructor(readonly outcome: Outcome, readonly status: number) {
    super(outcome === "UNCONFIRMED"
      ? "Agreement proposal unconfirmed; reconcile the same operation and payload"
      : "Agreement proposal not admitted");
    this.name = "WltProposalError";
  }
}
