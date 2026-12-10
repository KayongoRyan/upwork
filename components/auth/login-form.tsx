"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import type { CpmisPortalId } from "@/lib/portals";

const DEMO_PASSWORDS: Record<CpmisPortalId, string> = {
  administrator: "AdminDemo2026!",
  project_manager: "PmDemo2026!",
  site_engineer: "SeDemo2026!",
  quantity_surveyor: "QsDemo2026!",
};

const PORTAL_LABEL: Record<CpmisPortalId, string> = {
  administrator: "Administrator portal",
  project_manager: "Project manager portal",
  site_engineer: "Site engineer portal",
  quantity_surveyor: "Quantity surveyor portal",
};

const PORTAL_BASE: Record<CpmisPortalId, string> = {
  administrator: "/admin",
  project_manager: "/pm",
  site_engineer: "/se",
  quantity_surveyor: "/qs",
};

type Mode = "login" | "reset-request" | "reset-verify" | "reset-done";

export function LoginForm({ portal }: { portal: CpmisPortalId }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [mode, setMode] = useState<Mode>("login");

  useEffect(() => {
    if (searchParams.get("reset") === "1") setMode(searchParams.get("step") === "verify" ? "reset-verify" : "reset-request");
    if (searchParams.get("resetDone") === "1") setMode("reset-done");
  }, [searchParams]);
  const [email, setEmail] = useState(searchParams.get("email") ?? "");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [challengeId, setChallengeId] = useState<string | null>(searchParams.get("challengeId"));
  const [expiresAt, setExpiresAt] = useState<string | null>(searchParams.get("expiresAt"));
  const [demoOtp, setDemoOtp] = useState<string | null>(searchParams.get("demoOtp"));
  const [now, setNow] = useState<number | null>(null);
  const [mounted, setMounted] = useState(false);
  const [error, setError] = useState<string | null>(searchParams.get("error"));
  const [message, setMessage] = useState<string | null>(searchParams.get("message"));
  const [pending, setPending] = useState(false);

  useEffect(() => { setMounted(true); }, []);

  useEffect(() => {
    if (!expiresAt || mode !== "reset-verify") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt, mode]);

  const secondsLeft =
    expiresAt && mode === "reset-verify" && now !== null
      ? Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 1000))
      : null;
  const expired = secondsLeft === 0;
  const countdown =
    secondsLeft === null ? null : `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`;

  function resetMessages() {
    setError(null);
    setMessage(null);
  }

  function startReset() {
    resetMessages();
    setPassword("");
    setNewPassword("");
    setOtp("");
    setChallengeId(null);
    setExpiresAt(null);
    setDemoOtp(null);
    setMode("reset-request");
  }

  function backToLogin() {
    resetMessages();
    setPassword("");
    setNewPassword("");
    setOtp("");
    setChallengeId(null);
    setExpiresAt(null);
    setDemoOtp(null);
    setMode("login");
  }

  async function submitLogin(e: React.FormEvent) {
    e.preventDefault();
    resetMessages();
    setPending(true);
    try {
      const res = await fetch("/api/auth/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ portal, email, password }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; redirectTo?: string } | null;
      if (!res.ok || !data?.ok) {
        setError(data?.error ?? "Sign-in failed.");
        return;
      }
      router.push(data.redirectTo ?? "/");
      router.refresh();
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setPending(false);
    }
  }

  async function requestReset(e: React.FormEvent) {
    e.preventDefault();
    resetMessages();
    setPending(true);
    try {
      const res = await fetch("/api/auth/password-reset/request-otp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ portal, email }),
      });
      const data = (await res.json().catch(() => null)) as
        | {
            ok?: boolean;
            error?: string;
            challengeId?: string;
            expiresAt?: string;
            delivery?: "email" | "demo";
            demoOtp?: string;
            message?: string;
          }
        | null;
      if (!res.ok || !data?.ok) {
        setError(data?.error ?? "Could not send reset code.");
        return;
      }
      if (!data.challengeId) {
        setMessage(data.message ?? "If an account exists for this email, a reset code was sent.");
        return;
      }
      setChallengeId(data.challengeId);
      setExpiresAt(data.expiresAt ?? null);
      setNow(Date.now());
      setDemoOtp(data.demoOtp ?? null);
      setMode("reset-verify");
      setMessage(
        data.delivery === "demo"
          ? "Demo mode: use the code shown below."
          : `Reset code sent to ${email}.`,
      );
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setPending(false);
    }
  }

  async function verifyReset(e: React.FormEvent) {
    e.preventDefault();
    if (!challengeId) return;
    resetMessages();
    setPending(true);
    try {
      const res = await fetch("/api/auth/password-reset/verify-otp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ portal, challengeId, otp, newPassword }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; error?: string; message?: string; confirmationEmailSent?: boolean }
        | null;
      if (!res.ok || !data?.ok) {
        setError(data?.error ?? "Could not reset password.");
        return;
      }
      setPassword("");
      setNewPassword("");
      setOtp("");
      setChallengeId(null);
      setExpiresAt(null);
      setDemoOtp(null);
      setMode("reset-done");
      setMessage(
        data.confirmationEmailSent
          ? "Password reset successful. A confirmation email was sent. You can now sign in."
          : "Password reset successful. You can now sign in with your new password.",
      );
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="w-full max-w-md rounded-[28px] border border-black/5 bg-white p-6 shadow-[0_18px_50px_rgba(0,0,0,0.06)]">
      <p className="text-xs font-medium uppercase tracking-[0.18em] text-black/45">CPMIS</p>
      <h1 className="mt-2 text-2xl font-semibold text-black">{PORTAL_LABEL[portal]}</h1>
      <p className="mt-1 text-sm text-black/55">
        {mode === "login"
          ? "Sign in with your email and password."
          : mode === "reset-request"
            ? "Enter your email to receive a password reset code."
            : mode === "reset-verify"
              ? "Enter the reset code and your new password."
              : "Your password has been updated."}
      </p>

      {mode === "login" ? (
        <form className="mt-6 grid gap-4" action="/api/auth/sign-in" method="post" onSubmit={submitLogin}>
          <input type="hidden" name="portal" value={portal} />
          <Field label="Email" htmlFor="email">
            <Input id="email" name="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          <Field label="Password" htmlFor="password">
            <Input id="password" name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
          <div className="flex justify-end -mt-2">
            <button type="button" onClick={startReset} className="text-sm text-[#d97757] hover:underline">
              Forgot password?
            </button>
          </div>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          <Button type="submit" disabled={pending}>{pending ? "Signing in..." : "Sign in"}</Button>
        </form>
      ) : null}

      {mode === "reset-request" ? (
        <form className="mt-6 grid gap-4" action="/api/auth/password-reset/request-otp" method="post" onSubmit={requestReset}>
          <input type="hidden" name="portal" value={portal} />
          <Field label="Email" htmlFor="reset-email">
            <Input id="reset-email" name="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          {message ? <p className="text-sm text-emerald-700">{message}</p> : null}
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          <Button type="submit" disabled={pending}>{pending ? "Sending code..." : "Send reset code"}</Button>
          <button type="button" onClick={backToLogin} className="text-sm text-black/55 underline underline-offset-2 hover:text-black">
            Back to sign in
          </button>
        </form>
      ) : null}

      {mode === "reset-verify" ? (
        <form className="mt-6 grid gap-4" action="/api/auth/password-reset/verify-otp" method="post" onSubmit={verifyReset}>
          <input type="hidden" name="portal" value={portal} />
          <input type="hidden" name="challengeId" value={challengeId ?? ""} />
          <input type="hidden" name="email" value={email} />
          <input type="hidden" name="expiresAt" value={expiresAt ?? ""} />
          <div className="rounded-2xl bg-[#f7f4f2] px-4 py-3 text-sm text-black/65">
            <p><span className="font-medium text-black/80">Code sent to:</span> {email}</p>
            {countdown ? (
              <p className={expired ? "mt-1 font-medium text-destructive" : "mt-1 text-black/55"}>
                {expired ? "Code expired. Request a new code." : `Code expires in ${countdown}`}
              </p>
            ) : null}
          </div>
          <Field label="Verification code" htmlFor="reset-otp">
            <Input
              id="reset-otp"
              name="otp"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 10))}
              placeholder="Verification code"
              maxLength={10}
              required
            />
          </Field>
          <Field label="New password" htmlFor="new-password" hint="At least 8 characters">
            <Input
              id="new-password"
              name="newPassword"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              required
              minLength={8}
            />
          </Field>
          {demoOtp ? (
            <div className="rounded-2xl bg-[#fff7f3] px-4 py-3 text-sm text-black/70">
              <p className="font-medium text-black/80">Demo reset code</p>
              <p className="mt-1 font-mono text-base tracking-[0.2em] text-black">{demoOtp}</p>
            </div>
          ) : null}
          {message ? <p className="text-sm text-emerald-700">{message}</p> : null}
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          <Button type="submit" disabled={pending || (mounted && (expired || otp.length < 6 || newPassword.length < 8))}>
            {pending ? "Resetting..." : "Reset password"}
          </Button>
          <button type="button" onClick={startReset} className="text-sm text-black/55 underline underline-offset-2 hover:text-black">
            Request a new code
          </button>
        </form>
      ) : null}

      {mode === "reset-done" ? (
        <div className="mt-6 grid gap-4">
          {message ? <p className="rounded-2xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{message}</p> : null}
          <Button type="button" onClick={backToLogin}>Back to sign in</Button>
        </div>
      ) : null}

      {mode === "login" ? (
        <>
          <p className="mt-5 text-center text-sm text-black/55">
            New here?{" "}
            <Link href={`${PORTAL_BASE[portal]}/signup`} className="font-medium text-[#d97757] hover:underline">
              Create an account
            </Link>
          </p>

          <div className="mt-4 rounded-2xl bg-[#fff7f3] px-4 py-3 text-xs text-black/60">
            <p className="font-medium text-black/75">Demo password ({PORTAL_LABEL[portal].replace(" portal", "")})</p>
            <p className="mt-1 font-mono">{DEMO_PASSWORDS[portal]}</p>
          </div>
        </>
      ) : null}
    </div>
  );
}
