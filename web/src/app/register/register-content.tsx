"use client";

import React, { useState } from "react";
import { useSearchParams } from "next/navigation";
import { RegisterStep1Card, Step1Data } from "@/components/auth/register-step1-card";
import { RegisterStep2Card, Step2Data } from "@/components/auth/register-step2-card";
import { RegisterStep3Card, Step3Data } from "@/components/auth/register-step3-card";
import { RegisterSuccessCard } from "@/components/auth/register-success-card";
import { isApiHttpError, publicApiRequest } from "@/lib/api-client";

export type RegisterStep = 1 | 2 | 3 | "success";

export interface RegisterFormData extends Step1Data, Step2Data, Step3Data {}

export function RegisterContent() {
  const searchParams = useSearchParams();

  const [step, setStep] = useState<RegisterStep>(1);
  const [formData, setFormData] = useState<RegisterFormData>({
    organizationName: searchParams.get("name") || "",
    tenantSlug: searchParams.get("slug") || "",
    industry: searchParams.get("industry") || "",
    adminName: searchParams.get("adminName") || "",
    adminEmail: searchParams.get("email") || "",
    password: "",
    confirmPassword: "",
    invites: ["", ""],
  });

  const [duplicateError, setDuplicateError] = useState<string | null>(null);
  const [generalError, setGeneralError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [registeredResult, setRegisteredResult] = useState<{
    tenant_id?: string;
    slug: string;
    name: string;
    admin_email: string;
  } | null>(null);

  const updateFormData = (updated: Partial<RegisterFormData>) => {
    setFormData((prev) => ({ ...prev, ...updated }));
  };

  const submitRegistration = async (teamInvites: string[]) => {
    if (isSubmitting) return;

    setIsSubmitting(true);
    setGeneralError(null);
    setDuplicateError(null);

    const cleanInvites = teamInvites
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email.length > 0);

    const payload = {
      name: formData.organizationName.trim(),
      slug: formData.tenantSlug.trim(),
      industry: formData.industry.trim() || undefined,
      admin_name: formData.adminName.trim(),
      admin_email: formData.adminEmail.trim().toLowerCase(),
      password: formData.password,
      allowed_domain: formData.adminEmail.split("@")[1] || undefined,
      invites: cleanInvites,
    };

    try {
      const result = await publicApiRequest<{
        tenant_id?: string;
        slug?: string;
        name?: string;
        admin_email?: string;
      }>("/tenants/register", {
        method: "POST",
        body: JSON.stringify(payload),
      });

      setRegisteredResult({
        tenant_id: result.tenant_id,
        slug: result.slug || formData.tenantSlug,
        name: result.name || formData.organizationName,
        admin_email: result.admin_email || formData.adminEmail,
      });
      setStep("success");
    } catch (err: unknown) {
      if (isApiHttpError(err)) {
        if (err.status === 409) {
          // Figma 491:1188: duplicate detected, navigate back to step 1
          setDuplicateError(
            err.detail ||
              "Organization name or tenant slug is already taken. Please choose a different slug.",
          );
          setStep(1);
          return;
        }
        if (err.status === 422) {
          setGeneralError(
            err.detail ||
              "Invalid registration data. Please verify your fields.",
          );
          return;
        }
        setGeneralError(
          "We could not provision your workspace due to a server error. Please try again or contact support.",
        );
        return;
      }

      setGeneralError(
        "Network connection failed. Please ensure the backend service is running and try again.",
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="w-full flex justify-center items-center">
      {step === 1 && (
        <RegisterStep1Card
          data={{
            organizationName: formData.organizationName,
            tenantSlug: formData.tenantSlug,
            industry: formData.industry,
          }}
          onChange={updateFormData}
          onNext={() => setStep(2)}
          duplicateError={duplicateError}
          onClearDuplicateError={() => setDuplicateError(null)}
        />
      )}

      {step === 2 && (
        <RegisterStep2Card
          data={{
            adminName: formData.adminName,
            adminEmail: formData.adminEmail,
            password: formData.password,
            confirmPassword: formData.confirmPassword,
          }}
          organizationName={formData.organizationName}
          onChange={updateFormData}
          onNext={() => setStep(3)}
          onBack={() => setStep(1)}
        />
      )}

      {step === 3 && (
        <RegisterStep3Card
          data={{
            invites: formData.invites,
          }}
          organizationName={formData.organizationName}
          onChange={updateFormData}
          onSubmit={() => submitRegistration(formData.invites)}
          onSkip={() => submitRegistration([])}
          onBack={() => setStep(2)}
          isSubmitting={isSubmitting}
          error={generalError}
        />
      )}

      {step === "success" && (
        <RegisterSuccessCard
          organizationName={registeredResult?.name || formData.organizationName}
          slug={registeredResult?.slug || formData.tenantSlug}
          adminName={formData.adminName}
          adminEmail={registeredResult?.admin_email || formData.adminEmail}
        />
      )}
    </div>
  );
}
