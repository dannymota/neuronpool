import { Button } from "@/components/ui/button";
import { forgetChat } from "@/lib/ask";

export function SwitchAccount({ next }: { next: string }) {
  return (
    <form method="post" action="/logout" onSubmit={forgetChat} className="flex justify-center">
      <input type="hidden" name="next" value={next} />
      <Button type="submit" variant="link">
        Use another account
      </Button>
    </form>
  );
}
