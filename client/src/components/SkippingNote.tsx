import { useLang } from "@/i18n";
import { Button } from "@/components/ui/button";

/**
 * "These have already come up, so they are off the wheel" — for the two pages a
 * visitor can spin without signing in. Said next to the wheel the places are
 * missing from, with the way to undo it (AGENTS.md failure mode 58).
 */
export default function SkippingNote({
  count,
  onPutBack,
  disabled = false,
}: {
  count: number;
  onPutBack: () => void;
  disabled?: boolean;
}) {
  const { t } = useLang();
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-3 text-center">
      <p className="type-meta" style={{ color: "var(--body-warm)" }}>
        {t(count === 1 ? "demo.skipping.one" : "demo.skipping.other", { n: count })}
      </p>
      <Button type="button" variant="link" size="md" className="px-1" onClick={onPutBack} disabled={disabled}>
        {t("demo.putBack")}
      </Button>
    </div>
  );
}
