import { AuthFrame } from "@/components/auth-frame";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

export type PasswordProps = { kind: "forgot" | "reset"; error?: string; email?: string; token?: string; passwordMin: number };

export default function Password({ kind, error, email, token, passwordMin }: PasswordProps) {
  const forgot = kind === "forgot";
  return (
    <AuthFrame>
      <form method="post" action={forgot ? "/forgot" : "/reset"} aria-labelledby="password-title">
        <FieldGroup className="gap-6">
          <h1 id="password-title" className="text-center text-title font-bold">
            {forgot ? "Reset Password" : "New Password"}
          </h1>
          {error ? <FieldError className="text-center">{error}</FieldError> : null}
          {forgot ? (
            <Field>
              <FieldLabel htmlFor="email">Email</FieldLabel>
              <Input id="email" name="email" type="email" autoComplete="email" spellCheck={false} required defaultValue={email} />
            </Field>
          ) : (
            <Field>
              <input type="hidden" name="token" value={token} />
              <FieldLabel htmlFor="new_password">New password</FieldLabel>
              <Input id="new_password" name="new_password" type="password" autoComplete="new-password" required minLength={passwordMin} placeholder={`${passwordMin}+ characters`} />
            </Field>
          )}
          <Button type="submit" size="lg" className="w-full">
            {forgot ? "Send link" : "Change password"}
          </Button>
          <FieldDescription className="text-center">
            <a className="link" href="/login">
              Sign in
            </a>
          </FieldDescription>
        </FieldGroup>
      </form>
    </AuthFrame>
  );
}
