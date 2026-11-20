import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Terms of Service | Recensa" };
export default function TermsPage() {
  return <main className="min-h-screen bg-[#f6f7f3] px-6 py-12 text-[#18332e]">
    <article className="mx-auto max-w-3xl space-y-7 leading-7">
      <Link href="/" className="font-bold">← Recensa</Link>
      <h1 className="text-4xl font-semibold">Terms of Service</h1>
      <p className="text-sm text-[#66766d]">Last updated: November 20, 2026</p>
      <p>Recensa is a business receivables management application currently in development. These terms describe basic conditions for access to the service during its limited availability.</p>
      <h2 className="text-xl font-semibold">Authorized use</h2>
      <p>Users must have authority to act for the organization they represent and to connect any accounting or email account they authorize. Users are responsible for ensuring invoice records, recipients, message content, and collection activities are lawful and accurate.</p>
      <h2 className="text-xl font-semibold">Customer communications</h2>
      <p>Organizations are responsible for their customer relationships, collection instructions, and compliance with applicable debt-collection, privacy, marketing, and communications laws. Recensa provides workflow tools and does not independently determine whether a debt is valid or legally collectible.</p>
      <h2 className="text-xl font-semibold">Third-party integrations</h2>
      <p>Connected accounting and email services are subject to their respective providers' terms. Integrations can be interrupted or unavailable. Users should verify important account balances and customer communications in the original systems.</p>
      <h2 className="text-xl font-semibold">Availability</h2>
      <p>As the service is under development, features may change, be unavailable, or be withdrawn. Do not rely on Recensa as the sole record of an invoice, payment, or customer communication.</p>
      <h2 className="text-xl font-semibold">Questions</h2>
      <p>For questions about these terms or the service, contact <a className="underline" href="mailto:recensa@googlegroups.com">recensa@googlegroups.com</a>. See also our <Link href="/privacy" className="underline">Privacy Policy</Link>.</p>
      <p className="border-t border-[#dce6dc] pt-6 text-sm text-[#66766d]">These initial terms require legal and business-owner review before Recensa becomes generally available.</p>
    </article>
  </main>;
}
