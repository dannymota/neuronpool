import { APP_URL } from "@neuronpool/shared";

import { questionsData } from "@/document";
import AddComputer, { QUESTIONS } from "@/pages/cli";
import { sitePage } from "./view";

export function cliHtml(appUrl: string = APP_URL, user: { email: string } | null = null): string {
  const origin = appUrl.replace(/\/$/, "");
  return sitePage("cli", AddComputer, { user, origin }, {
    title: "Add Computer",
    description: "Add a Mac, Windows or Linux computer to your pool with one command. Set the hours and pause at any time.",
    path: "/cli",
    origin,
    structured: [questionsData(QUESTIONS)],
  });
}
