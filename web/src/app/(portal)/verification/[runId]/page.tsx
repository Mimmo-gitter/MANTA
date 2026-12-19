import { VerificationEvidenceMatrix } from "@/components/verification/verification-evidence-matrix";

interface VerificationRunDetailPageProps {
  params: Promise<{ runId: string }>;
}

export default async function VerificationRunDetailPage({
  params,
}: VerificationRunDetailPageProps) {
  const { runId } = await params;
  let decodedRunId = runId;
  try {
    decodedRunId = decodeURIComponent(runId);
  } catch {
    decodedRunId = runId;
  }
  return <VerificationEvidenceMatrix runId={decodedRunId} />;
}
