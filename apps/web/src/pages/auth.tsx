import { useEffect } from "react";

import { AuthFrame } from "@/components/auth-frame";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { keepUnsent } from "@/lib/unsent";

export type AuthProps = {
  kind: "signup" | "login";
  error?: string;
  email?: string;
  next?: string;
  reason?: "invite" | "device";
  passwordMin: number;
  google?: boolean;
  forgot?: boolean;
  terms?: boolean;
};

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="size-5 shrink-0">
      <path d="M23.49 12.275c0-.85-.075-1.675-.215-2.475H12v4.69h6.45c-.28 1.5-1.125 2.775-2.395 3.625v3.01h3.875c2.265-2.085 3.56-5.16 3.56-8.85z" fill="#4285F4" />
      <path d="M12 24c3.24 0 5.955-1.075 7.94-2.91l-3.875-3.01c-1.075.72-2.45 1.15-4.065 1.15-3.125 0-5.77-2.11-6.715-4.945H1.28v3.105C3.255 21.31 7.31 24 12 24z" fill="#34A853" />
      <path d="M5.285 14.285A7.21 7.21 0 014.91 12c0-.795.135-1.565.375-2.285V6.61H1.28A11.99 11.99 0 000 12c0 1.935.465 3.765 1.28 5.39l4.005-3.105z" fill="#FBBC05" />
      <path d="M12 4.77c1.76 0 3.34.605 4.585 1.795l3.435-3.435C17.95 1.19 15.235 0 12 0 7.31 0 3.255 2.69 1.28 6.61l4.005 3.105C6.23 6.88 8.875 4.77 12 4.77z" fill="#EA4335" />
    </svg>
  );
}

export default function Auth({ kind, error, email, next, reason, passwordMin, google, forgot, terms = true }: AuthProps) {
  useEffect(() => keepUnsent(next), [next]);
  const signup = kind === "signup";
  const query = next ? `?next=${encodeURIComponent(next)}` : "";
  const joining = signup ? "Create an account to" : "Sign in to";
  const intro = reason === "invite" ? `${joining} join the pool.` : reason === "device" ? `${joining} add your computer.` : null;
  return (
    <AuthFrame>
      {google && !signup ? (
        <form id="google" method="post" action={`/auth/google${query}`} aria-label="Continue with Google">
          <input type="hidden" name="kind" value={kind} />
          {next ? <input type="hidden" name="next" value={next} /> : null}
        </form>
      ) : null}
      <form method="post" action={`/${kind}${query}`} aria-labelledby="auth-title">
        <FieldGroup className="gap-6">
          <div className="flex flex-col items-center gap-2 text-center">
            <h1 id="auth-title" className="text-title font-bold">
              {signup ? "Create Account" : "Sign In"}
            </h1>
            {intro ? <p className="text-balance text-muted-foreground">{intro}</p> : null}
          </div>
          {error ? <FieldError className="text-center">{error}</FieldError> : null}
          {next ? <input type="hidden" name="next" value={next} /> : null}
          <Field>
            <FieldLabel htmlFor="email">Email</FieldLabel>
            <Input id="email" name="email" type="email" autoComplete="email" spellCheck={false} required defaultValue={email} />
          </Field>
          <Field>
            <div className="flex items-center justify-between gap-3">
              <FieldLabel htmlFor="password">Password</FieldLabel>
              {forgot && !signup ? (
                <a className="link" href="/forgot">
                  Forgot password?
                </a>
              ) : null}
            </div>
            <Input
              id="password"
              name="password"
              type="password"
              required
              minLength={signup ? passwordMin : undefined}
              autoComplete={signup ? "new-password" : "current-password"}
              placeholder={signup ? `${passwordMin}+ characters` : undefined}
            />
          </Field>
          {signup && terms ? (
            <Field orientation="horizontal">
              <input type="checkbox" id="accepted_terms" name="accepted_terms" value="1" required className="mt-0.5 size-5 shrink-0 accent-primary outline-offset-2" />
              <FieldLabel htmlFor="accepted_terms" className="block font-normal">
                I agree to the{" "}
                <a className="link" href="/terms">
                  terms of service
                </a>
              </FieldLabel>
            </Field>
          ) : null}
          <Button type="submit" size="lg" className="w-full min-w-0 whitespace-nowrap">
            <span className="min-w-0 truncate">{signup ? "Create account" : "Sign in"}</span>
          </Button>
          {google || !signup ? (
            <Field>
              <FieldDescription className="text-center">Or continue with</FieldDescription>
              {google ? (
                <Button type="submit" {...(signup ? { formAction: `/auth/google${query}`, formNoValidate: true, name: "kind", value: "signup" } : { form: "google" })} variant="secondary" size="lg" aria-label="Continue with Google" className="w-full min-w-0 whitespace-nowrap">
                  <GoogleMark />
                  <span className="min-w-0 truncate">Google</span>
                </Button>
              ) : null}
              {signup ? null : (
                <Button type="submit" name="sso" value="1" formNoValidate variant="secondary" size="lg" className="w-full min-w-0 whitespace-nowrap">
                  <span className="min-w-0 truncate">Organization</span>
                </Button>
              )}
            </Field>
          ) : null}
          <FieldDescription className="text-center">
            {signup ? "Already have an account? " : "New here? "}
            <a className="link" href={signup ? `/login${query}` : `/signup${query}`}>
              {signup ? "Sign in" : "Create account"}
            </a>
          </FieldDescription>
        </FieldGroup>
      </form>
    </AuthFrame>
  );
}
