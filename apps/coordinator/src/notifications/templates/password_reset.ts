import type { NotifyTemplate } from "./types";

export function passwordResetTemplate({ link }: { link: string }): NotifyTemplate {
  const lead = "Choose a new NeuronPool password with this link. It works once, for one hour.";
  const calm = "Not you? Ignore this email. Your password stays the same.";
  return {
    subject: "NeuronPool: Reset Password",
    text: [lead, "", link, "", calm].join("\n"),
    html: `<p>${lead}</p>\n<p><a href="${link.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">Reset password</a></p>\n<p>${calm}</p>`,
  };
}
