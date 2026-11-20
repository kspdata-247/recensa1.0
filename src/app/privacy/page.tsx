import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Privacy Policy | Recensa" };
export default function PrivacyPage() {
  return <main className="min-h-screen bg-[#f6f7f3] px-6 py-12 text-[#18332e]">
    <article className="mx-auto max-w-3xl space-y-7 leading-7">
      <Link href="/" className="font-bold">← Recensa</Link>
      <h1 className="text-4xl font-semibold">Privacy Policy</h1>
      <p className="text-sm text-[#66766d]">Last updated: November 20, 2026</p>
      <p>Recensa provides tools for businesses to manage overdue invoices and customer follow-ups. This notice explains the information the service uses and why. The service is currently in development.</p>
      <h2 className="text-xl font-semibold">Information processed</h2>
      <p>When an organization connects an accounting service, Recensa processes customer and invoice information such as names, contact details, invoice identifiers, due dates, amounts, balances and payment status. When an organization connects Google email, Recensa requests permission to read email messages and send email on behalf of the connected account. Email information may be used to identify customer replies and manage collection conversations. Recensa also processes account, organization, activity and configuration information.</p>
      <h2 className="text-xl font-semibold">Purposes and permissions</h2>
      <p>Information is used to display receivables, prepare and send authorized follow-ups, recognize replies, reconcile payments, track disputes and payment commitments, maintain service security and operate the product. Google Gmail access is requested using the gmail.readonly and gmail.send scopes. Access to a connected mailbox does not itself activate automatic sending.</p>
      <h2 className="text-xl font-semibold">Service providers and data access</h2>
      <p>Recensa uses infrastructure and integration providers to operate the service, including Google for connected Gmail accounts and Intuit for connected QuickBooks accounts. Draft-generation functionality may process relevant invoice and conversation context through an external language-model service. Authorized organization users can access information according to their permissions.</p>
      <h2 className="text-xl font-semibold">Storage and security</h2>
      <p>Recensa stores operational records in its application database and uses encrypted storage for connected mailbox credentials. No internet-connected service can guarantee absolute security.</p>
      <h2 className="text-xl font-semibold">Retention and requests</h2>
      <p>Records may be retained while an organization uses the service and as needed for operational, security, and legal purposes. For access, correction, deletion, or questions about data handled by Recensa, contact <a className="underline" href="mailto:recensa@googlegroups.com">recensa@googlegroups.com</a>. Requests may require verification and may be subject to applicable obligations.</p>
      <h2 className="text-xl font-semibold">Google user data</h2>
      <p>Google user data accessed through Gmail permissions is used to provide mailbox-related features requested by the connected organization, not for advertising. Recensa does not sell Google user data. Access is limited to service operation and authorized users and providers as needed to deliver those features, subject to applicable law and user direction.</p>
      <p className="border-t border-[#dce6dc] pt-6 text-sm text-[#66766d]">This policy should be reviewed against actual production data flows and applicable law before general customer launch.</p>
    </article>
  </main>;
}
