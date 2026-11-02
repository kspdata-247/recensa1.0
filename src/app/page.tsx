import QuickAccessPage from "./dashboard/quick-access/page";
import PublicHomepage from "./public-homepage";

export default function HomePage() {
  if (process.env.VERCEL_ENV === "preview") {
    return <QuickAccessPage />;
  }

  return <PublicHomepage />;
}
