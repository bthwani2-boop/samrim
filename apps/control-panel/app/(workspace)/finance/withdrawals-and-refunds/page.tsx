import { useSearchParams } from "react-router";
import WithdrawalCompensationReview from "../../../../src/features/finance/withdrawal-compensation-review";
import styles from "../../../../src/features/operator-shell/operator-shell.module.css";

export default function Page() {
  const [params] = useSearchParams();
  return (
    <main className={styles.workspace} aria-labelledby="withdrawals-refunds-heading">
      <h1 id="withdrawals-refunds-heading">السحب اليدوي الاستثنائي وتعويضات الاسترداد</h1>
      <WithdrawalCompensationReview
        initialWithdrawalId={params.get("withdrawalId") ?? ""}
        initialOrderId={params.get("orderId") ?? ""}
      />
    </main>
  );
}
