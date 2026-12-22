import type { TrainingError } from "@neuronpool/shared";

import { letter, siteOf } from "./letter";
import type { NotifyTemplate } from "./types";

export type EndedTraining = { name: string; error: TrainingError | null };

const WHY: Record<TrainingError, string> = {
  no_memory: "The model did not fit in the computers' memory. Train a smaller one, or add a computer with more memory.",
  no_space: "A computer's disk is full. Free some space, then start it again.",
  download_failed: "The model did not download. Check the computers' internet, then start it again.",
  damaged: "A file arrived damaged. Start it again.",
  engine_failed: "The training engine did not start. Update the app on each computer, then start it again.",
  unsupported: "These computers can't train this model. Train a smaller one, or add another computer.",
  bad_numbers: "The computers' results did not match. Start it again with other computers.",
  failed: "The computers stopped early. Keep them online, then start it again.",
};

export function trainingEndedTemplate(data: { training: EndedTraining; done: boolean; unsubscribe_url: string }): NotifyTemplate {
  const { name, error } = data.training;
  if (!data.done) return letter({ subject: "NeuronPool: Training Failed", lead: `${name} stopped before it finished.`, next: WHY[error ?? "failed"], unsubscribe_url: data.unsubscribe_url });
  return letter({
    subject: "NeuronPool: Training Finished",
    lead: `${name} is trained.`,
    next: "It loads on your computers by itself, then answers on the Ask page.",
    open: { label: "Open models", url: `${siteOf(data.unsubscribe_url)}/dashboard/models` },
    unsubscribe_url: data.unsubscribe_url,
  });
}
