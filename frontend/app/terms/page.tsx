import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { brandingFromEnv } from '@/lib/branding';
import { legalOperator } from '@/lib/site/legal';
import { isOriginlessSelfHost } from '@/lib/site/origin';
import { BrandLogo } from '@/components/ui/custom/BrandLogo';

const BRANDING = brandingFromEnv();
const ORIGINLESS = isOriginlessSelfHost();

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: `Terms of Service · ${BRANDING.name}`,
  description: `The terms that govern your use of this ${BRANDING.name} instance: your account, acceptable use, AI-generated output, and responsibilities.`,
  ...(ORIGINLESS ? { openGraph: { images: [] }, twitter: { images: [] } } : {}),
};

const LAST_UPDATED = 'October 14, 2026';

export default function TermsOfServicePage() {
  const operator = legalOperator();
  return (
    <div className="h-dvh overflow-y-auto bg-background text-ink">
      <header className="sticky top-0 z-10 border-b border-line bg-background/90 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between px-5 md:px-8">
          <Link
            href="/"
            className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-ink-2 transition-colors hover:text-ink"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            <span>Back to {BRANDING.name}</span>
          </Link>
          <div className="inline-flex items-center gap-2 text-sm font-medium text-ink">
            <BrandLogo size={22} className="size-[22px] rounded-md object-cover" />
            <span>{BRANDING.name}</span>
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1} className="mx-auto w-full max-w-3xl px-5 pb-16 pt-8 outline-none md:px-8 sm:pt-12">
        <h1 className="m-0 mb-2 font-serif text-[clamp(30px,5vw,42px)] font-normal leading-tight text-ink">
          Terms of Service
        </h1>
        <div className="prose prose-sm dark:prose-invert max-w-none">
          <p className="mb-6 text-sm text-muted-foreground">Last updated: {LAST_UPDATED}</p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">1. Acceptance of Terms</h2>
          <p className="mb-4 text-sm leading-relaxed">{operator.termsSentence()}</p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">2. Description of Service</h2>
          <p className="mb-4 text-sm leading-relaxed">
            {BRANDING.name} is an open-source multi-model AI workspace and agent harness supporting chat, document
            analysis, long-term memory, coding workspaces, scheduled automations, and tool integrations.
          </p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">3. User Accounts</h2>
          <ul className="mb-4 ml-5 list-disc space-y-1.5 text-sm">
            <li>You must provide a valid email address or directory login authorized by this instance.</li>
            <li>You are responsible for maintaining the security of your account credentials and API tokens.</li>
            <li>You must not share your account credentials with unauthorized users.</li>
          </ul>

          <h2 id="acceptable-use" className="mb-3 mt-6 scroll-mt-20 text-lg font-semibold">
            4. Acceptable Use
          </h2>
          <p className="mb-2 text-sm leading-relaxed">You agree not to use the Service to:</p>
          <ul className="mb-4 ml-5 list-disc space-y-1.5 text-sm">
            <li>Generate or distribute content that violates applicable laws or regulations.</li>
            <li>Attempt to circumvent access controls, workspace boundaries, or rate limits.</li>
            <li>Interfere with or disrupt the Service, its workers, or connected infrastructure.</li>
            <li>Abuse connected external tools, integrations, or model endpoints without authorization.</li>
          </ul>

          <h2 className="mb-3 mt-6 text-lg font-semibold">5. AI-Generated Content</h2>
          <p className="mb-4 text-sm leading-relaxed">
            Responses are produced by the AI models configured on this instance and may contain errors or inaccuracies.
            Do not rely on AI output as professional, legal, medical, or financial advice without independent
            verification.
          </p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">6. Content Ownership</h2>
          <p className="mb-4 text-sm leading-relaxed">
            You retain ownership of the content you submit to the Service, subject to any workplace or organizational
            policies set by the operator of this instance.
          </p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">7. Usage Limits</h2>
          <p className="mb-4 text-sm leading-relaxed">
            The operator of this instance may configure rate limits, model spend caps, or feature quotas and may adjust
            or enforce them at any time.
          </p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">8. Limitation of Liability</h2>
          <p className="mb-4 text-sm leading-relaxed">
            The Service is provided &quot;as is&quot; without warranties of any kind. Neither the operator nor upstream
            software contributors are liable for indirect, incidental, or consequential damages arising from use of the
            Service.
          </p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">9. Termination</h2>
          <p className="mb-4 text-sm leading-relaxed">
            The operator may suspend or terminate access for violation of these terms or organizational policy. You may
            delete your account from Settings where enabled.
          </p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">10. Changes to Terms</h2>
          <p className="mb-4 text-sm leading-relaxed">
            These Terms of Service may be updated from time to time. Continued use of the Service after changes
            constitutes acceptance of the updated terms.
          </p>

          <h2 className="mb-3 mt-6 text-lg font-semibold">11. Contact</h2>
          <p className="mb-4 text-sm leading-relaxed">
            If you have questions about these Terms of Service, please contact
            {operator.contactEmail ? (
              <>
                {' '}
                <a
                  href={`mailto:${operator.contactEmail}`}
                  className="text-primary underline underline-offset-4 hover:opacity-80"
                >
                  {operator.contactEmail}
                </a>
                .
              </>
            ) : (
              ' the operator of this instance.'
            )}
          </p>

          <div className="mt-8 border-t pt-6">
            <p className="text-center text-xs text-muted-foreground/60">
              © {new Date().getFullYear()} {BRANDING.name}
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}
