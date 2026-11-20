import Link from "next/link";

export default function PublicHomepage() {
  return (
    <main className="min-h-screen bg-[#f6f7f3] text-[#18332e]">
      <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-7">
        <Link href="/" className="text-xl font-bold tracking-tight">recensa<span className="text-[#36a18b]">.</span></Link>
        <Link href="/login" className="rounded-full border border-[#18332e]/20 px-5 py-2 text-sm font-medium hover:bg-white">Sign in</Link>
      </div>
      <section className="mx-auto grid max-w-5xl gap-12 px-6 pb-24 pt-24 md:grid-cols-2 md:items-center">
        <div>
          <p className="mb-5 text-xs font-bold uppercase tracking-[.25em] text-[#398d7a]">Receivables, handled</p>
          <h1 className="text-5xl font-semibold leading-[1.07] tracking-tight md:text-6xl">Less chasing.<br />More getting paid.</h1>
          <p className="mt-7 max-w-lg text-lg leading-8 text-[#52645e]">Recensa helps businesses manage overdue invoices, organize follow-ups, and track payment commitments in one straightforward workspace.</p>
          <div className="mt-9 flex flex-wrap gap-3">
            <Link href="/login" className="rounded-full bg-[#18332e] px-6 py-3 font-semibold text-white hover:bg-[#2b5248]">Open Recensa</Link>
            <a href="mailto:recensa@googlegroups.com" className="rounded-full border border-[#18332e]/20 px-6 py-3 font-semibold">Contact us</a>
          </div>
          <p className="mt-5 text-sm text-[#687971]">Currently in development. Availability is limited.</p>
        </div>
        <div className="rounded-[2rem] border border-[#dce6dc] bg-white p-8 shadow-[0_25px_70px_-45px_#18332e]">
          <p className="text-xs font-semibold uppercase tracking-widest text-[#719083]">Your receivables desk</p>
          <div className="mt-8 space-y-4">
            {[
              ["01", "Connect accounting", "Keep overdue balances organized."],
              ["02", "Review follow-ups", "Use clear, professional customer messages."],
              ["03", "Track outcomes", "See replies, disputes, and payment promises."],
            ].map(([number, title, description]) => (
              <div key={number} className="flex gap-4 rounded-2xl bg-[#f5f8f4] p-5">
                <span className="text-sm font-bold text-[#3e9c87]">{number}</span>
                <div><h2 className="font-semibold">{title}</h2><p className="mt-1 text-sm leading-6 text-[#64766e]">{description}</p></div>
              </div>
            ))}
          </div>
        </div>
      </section>
      <footer className="mx-auto flex max-w-5xl flex-wrap justify-between gap-4 border-t border-[#dce6dc] px-6 py-8 text-sm text-[#64766e]">
        <span>© {new Date().getFullYear()} Recensa</span>
        <nav className="flex gap-6"><Link href="/privacy">Privacy</Link><Link href="/terms">Terms</Link><a href="mailto:recensa@googlegroups.com">Contact</a></nav>
      </footer>
    </main>
  );
}
