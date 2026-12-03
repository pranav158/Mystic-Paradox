import { useState, type FormEvent } from "react";
import { useAuth, describeAuthError } from "../auth/AuthContext";
import { Button } from "../components/Button";
import { Banner } from "../components/Banner";
import { AuthCard, AuthLayout } from "../components/AuthLayout";
import { UsernameField, useUsernameField } from "../components/UsernameField";
import { authErrorCode, stripAuthCode } from "../auth/authRules";

// Shown when an account (typically a fresh Discord sign-in) has no username yet. [2026-10-20] Also after staff rejected the account's
// username: the screen names it (it can't be used again, nor a respelling of it) and gives staff's reason.
export function SetUsernameScreen() {
  const { account, setUsername, logout } = useAuth();
  const rejected = account?.usernameRejected;
  const username = useUsernameField();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const validationError = username.validate();
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await setUsername(username.value);
    } catch (err) {
      // [2026-10-16] The server refused the name after the live check passed: on the field, like the sign-up form.
      if (authErrorCode(err) === "AUTH_USERNAME_REFUSED") {
        username.setRefusal(stripAuthCode(typeof err === "string" ? err : err instanceof Error ? err.message : ""));
      } else {
        setError(describeAuthError(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthLayout>
      <AuthCard
        title={rejected ? "Choose a new username" : "Choose your username"}
        subtitle="This is your name in-game and how other Slayers invite you."
      >
        <form onSubmit={handleSubmit} className="auth-form" noValidate>
          {rejected && (
            <Banner tone="muted">
              Staff asked you to choose a new username. <strong>{rejected.name}</strong> can't be used again, nor a spelling close to it.
              {rejected.reason ? <> Reason: {rejected.reason}</> : null}
            </Banner>
          )}
          {error && <Banner>{error}</Banner>}
          <UsernameField field={username} disabled={submitting} />
          <Button type="submit" size="lg" block loading={submitting} loadingLabel="Saving…" disabled={!username.ready}>
            Set username
          </Button>
          <p className="auth-foot">
            <button type="button" className="link" onClick={() => void logout()}>Cancel and sign out</button>
          </p>
        </form>
      </AuthCard>
    </AuthLayout>
  );
}
