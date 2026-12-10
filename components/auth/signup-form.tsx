"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import type { CpmisPortalId } from "@/lib/portals";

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

type Step = "details" | "otp";

export function SignupForm({ portal }: { portal: CpmisPortalId }) {
  const router = useRouter();
  const search = useSearchParams();
  const [step, setStep] = useState<Step>(search.get("step") === "otp" && search.get("challengeId") ? "otp" : "details");
  const [firstName, setFirstName] = useState(search.get("firstName") ?? "");
  const [lastName, setLastName] = useState(search.get("lastName") ?? "");
  const [phone, setPhone] = useState(search.get("phone") ?? "");
  const [email, setEmail] = useState(search.get("email") ?? "");
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [challengeId, setChallengeId] = useState<string | null>(search.get("challengeId"));
  const [demoOtp, setDemoOtp] = useState<string | null>(search.get("demoOtp"));
  const [expiresAt, setExpiresAt] = useState<string | null>(search.get("expiresAt"));
  const [now, setNow] = useState<number | null>(null);
  const [mounted, setMounted] = useState(false);
  const [error, setError] = useState<string | null>(search.get("error"));
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(
    search.get("step") === "otp" && search.get("challengeId")
      ? (search.get("delivery") === "demo"
          ? "Demo mode: use the code shown below."
          : (search.get("email")
              ? (search.get("resent") === "1"
                  ? `A new verification code was sent to ${search.get("email")}. Check your inbox and spam/junk folder.`
                  : `Verification code sent to ${search.get("email")}. Check your inbox and spam/junk folder.`)
              : null))
      : null,
  );

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!expiresAt || step !== "otp") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt, step]);

  const secondsLeft =
    expiresAt && step === "otp" && now !== null ? Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 1000)) : null;

  async function requestOtp(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setMessage(null);
    setPending(true);
    try {
      const res = await fetch("/api/auth/signup/request-otp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ portal, firstName, lastName, phone, email, password }),
      });
      const data = (await res.json().catch(() => null)) as
        | {
            ok?: boolean;
            error?: string;
            challengeId?: string;
            expiresAt?: string;
            delivery?: "email" | "demo";
            demoOtp?: string;
          }
        | null;
      if (!res.ok || !data?.ok || !data.challengeId) {
        setError(data?.error ?? "Could not send the verification code. Please check your details and try again.");
        return;
      }
      setChallengeId(data.challengeId);
      setExpiresAt(data.expiresAt ?? null);
      setNow(Date.now());
      setDemoOtp(data.demoOtp ?? null);
      setStep("otp");
      setMessage(
        data.delivery === "demo"
          ? "Demo mode: use the code shown below."
          : `Verification code sent to ${email}. Check your inbox and spam/junk folder.`,
      );
    } catch {
      setError("Could not reach the server. Your details are still here — please try again.");
    } finally {
      setPending(false);
    }
  }

  async function verifyOtp(e: React.FormEvent) {
    e.preventDefault();
    if (!challengeId) {
      setError("Request a verification code first.");
      return;
    }
    setError(null);
    setMessage(null);
    setPending(true);
    try {
      const res = await fetch("/api/auth/signup/verify-otp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ portal, challengeId, otp }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; error?: string; redirectTo?: string; message?: string }
        | null;
      if (!res.ok || !data?.ok) {
        setError(data?.error ?? "Verification failed. Check the code and try again.");
        return;
      }
      if (data.message) setMessage(data.message);
      router.push(data.redirectTo ?? PORTAL_BASE[portal]);
      router.refresh();
    } catch {
      setError("Could not reach the server. Your code was not submitted — please try again.");
    } finally {
      setPending(false);
    }
  }

  async function resend() {
    if (pending || !challengeId) return;
    setError(null);
    setMessage(null);
    setPending(true);
    try {
      const res = await fetch("/api/auth/signup/resend-otp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ portal, challengeId }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; error?: string; challengeId?: string; expiresAt?: string; delivery?: "email" | "demo"; demoOtp?: string }
        | null;
      if (!res.ok || !data?.ok || !data.challengeId) {
        setError(data?.error ?? "Could not resend verification code. Please try again.");
        return;
      }
      setChallengeId(data.challengeId);
      setExpiresAt(data.expiresAt ?? null);
      setNow(Date.now());
      setDemoOtp(data.demoOtp ?? null);
      setOtp("");
      setMessage(
        data.delivery === "demo"
          ? "Demo mode: use the new code shown below."
          : `A new verification code was sent to ${email}. Check your inbox and spam/junk folder.`,
      );
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setPending(false);
    }
  }

  function backToDetails() {
    if (pending) return;
    setOtp("");
    setChallengeId(null);
    setDemoOtp(null);
    setExpiresAt(null);
    setStep("details");
    setMessage("Edit your details, then request a new code.");
    setError(null);
  }

  const expired = secondsLeft === 0;
  const countdown =
    secondsLeft === null ? null : `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`;

  return (
    <div className="w-full max-w-md rounded-[28px] border border-black/5 bg-white p-6 shadow-[0_18px_50px_rgba(0,0,0,0.06)]">
      <p className="text-xs font-medium uppercase tracking-[0.18em] text-black/45">CPMIS</p>
      <h1 className="mt-2 text-2xl font-semibold text-black">{PORTAL_LABEL[portal]}</h1>
      <p className="mt-1 text-sm text-black/55">
        {step === "details"
          ? "Create your account to access this portal."
          : "Enter the verification code sent to your email."}
      </p>

      {step === "details" ? (
        <form className="mt-6 grid gap-4" action="/api/auth/signup/request-otp" method="post" onSubmit={requestOtp}>
          <input type="hidden" name="portal" value={portal} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="First name" htmlFor="firstName">
              <Input id="firstName" name="firstName" value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
            </Field>
            <Field label="Last name" htmlFor="lastName">
              <Input id="lastName" name="lastName" value={lastName} onChange={(e) => setLastName(e.target.value)} required />
            </Field>
          </div>
          <Field label="Phone number" htmlFor="phone" hint="Use international format, e.g. +2507...">
            <Input id="phone" name="phone" type="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required />
          </Field>
          <Field label="Email" htmlFor="email">
            <Input id="email" name="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          <Field label="Password" htmlFor="password" hint="At least 8 characters">
            <Input id="password" name="password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} />
          </Field>
          {message ? <p className="rounded-xl bg-[#f7f4f2] px-3 py-2 text-sm text-black/70">{message}</p> : null}
          {error ? <p role="alert" className="rounded-xl bg-destructive/5 px-3 py-2 text-sm text-destructive">{error}</p> : null}
          <Button type="submit" disabled={pending}>{pending ? "Sending code..." : "Send verification code"}</Button>
        </form>
      ) : (
        <form className="mt-6 grid gap-4" action="/api/auth/signup/verify-otp" method="post" onSubmit={verifyOtp}>
          <input type="hidden" name="portal" value={portal} />
          <input type="hidden" name="challengeId" value={challengeId ?? ""} />
          <input type="hidden" name="email" value={email} />
          <input type="hidden" name="phone" value={phone} />
          <input type="hidden" name="expiresAt" value={expiresAt ?? ""} />
          <div className="rounded-2xl bg-[#f7f4f2] px-4 py-3 text-sm text-black/65">
            <p><span className="font-medium text-black/80">Code sent to:</span> {email}</p>
            <p><span className="font-medium text-black/80">Phone:</span> {phone}</p>
            {countdown ? (
              <p className={expired ? "mt-1 font-medium text-destructive" : "mt-1 text-black/55"}>
                {expired ? "Code expired. Request a new code." : `Code expires in ${countdown}`}
              </p>
            ) : null}
          </div>
          <Field label="Verification code" htmlFor="otp">
            <Input
              id="otp"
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
          {demoOtp ? (
            <div className="rounded-2xl bg-[#fff7f3] px-4 py-3 text-sm text-black/70">
              <p className="font-medium text-black/80">Demo verification code</p>
              <p className="mt-1 font-mono text-base tracking-[0.2em] text-black">{demoOtp}</p>
              <p className="mt-1 text-xs text-black/50">Temporary demo fallback while email delivery is not configured.</p>
            </div>
          ) : null}
          {message ? <p className="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{message}</p> : null}
          {error ? <p role="alert" className="rounded-xl bg-destructive/5 px-3 py-2 text-sm text-destructive">{error}</p> : null}
          <Button type="submit" disabled={pending || (mounted && (expired || otp.length < 6))}>{pending ? "Verifying..." : "Verify and create account"}</Button>
          <div className="flex items-center justify-between gap-3 pt-1">
            <button
              type="submit"
              formAction="/api/auth/signup/resend-otp"
              formMethod="post"
              formNoValidate
              onClick={(e) => { e.preventDefault(); void resend(); }}
              disabled={pending || !challengeId || (mounted && !expired)}
              className="text-sm font-medium text-black/70 underline underline-offset-2 hover:text-black disabled:opacity-50"
              title={mounted && !expired ? "You can resend after the countdown finishes." : "Send a new code"}
            >
              {pending ? "Sending..." : "Resend code"}
            </button>
            <button type="button" onClick={backToDetails} disabled={pending} className="text-sm text-black/50 underline underline-offset-2 hover:text-black disabled:opacity-50">
              Edit details
            </button>
          </div>
        </form>
      )}

      <p className="mt-5 text-center text-sm text-black/55">
        Already have an account?{" "}
        <Link href={`${PORTAL_BASE[portal]}/login`} className="font-medium text-[#d97757] hover:underline">
          Sign in
        </Link>
      </p>
      <p className="mt-2 text-center text-sm text-black/55">
        <Link href={`${PORTAL_BASE[portal]}/login?reset=1`} className="font-medium text-[#d97757] hover:underline">
          Forgot password?
        </Link>
      </p>
    </div>
  );
}
