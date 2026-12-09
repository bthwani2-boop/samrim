type Outcome = "NOT_SENT" | "REJECTED" | "UNCONFIRMED";

export class WltReadError extends Error {
  readonly status: number;
  readonly outcome?: Outcome;

  constructor(status: number, outcome?: Outcome) {
    super("WLT wallet read unavailable");
    this.name = "WltReadError";
    this.status = status;
    if (outcome !== undefined) this.outcome = outcome;
  }
}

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
