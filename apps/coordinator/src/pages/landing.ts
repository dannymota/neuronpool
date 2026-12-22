import { questionsData, renderPage } from "@/document";
import Home, { FAQ } from "@/pages/home";
import { APP_URL } from "@neuronpool/shared";

export function landingHtml(origin: string = APP_URL): string {
  return renderPage("home", Home, { user: null }, {
    title: "Pool your Compute",
    description: "NeuronPool combines the computers you own into one pool for running open AI models, and pays you when the network uses them.",
    path: "/",
    origin,
    index: true,
    structured: [
      { "@type": "WebSite", name: "NeuronPool", url: `${origin.replace(/\/$/, "")}/` },
      { "@type": "Organization", name: "NeuronPool", url: origin, logo: `${origin.replace(/\/$/, "")}/_app/media/icon-180.png` },
      {
        "@type": "SoftwareApplication",
        name: "NeuronPool",
        applicationCategory: "UtilitiesApplication",
        operatingSystem: "macOS, Windows, Linux",
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      },
      questionsData(FAQ),
    ],
  });
}
