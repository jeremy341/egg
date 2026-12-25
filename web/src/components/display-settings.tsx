"use client";

import { useId, useState } from "react";
import { storeDisplay, useDisplay } from "@/components/display-store";
import { Segmented } from "@/components/segmented";
import type { Contrast, Display, LogTime, TextSize, Transparency, Typeface } from "@/lib/display";

function Choice<T extends string>({
  legend,
  hint,
  value,
  onChange,
  options,
}: {
  legend: string;
  hint: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string }[];
}) {
  const hintId = useId();
  return (
    <fieldset aria-describedby={hintId} className="min-w-0">
      <legend className="mb-1.5 font-medium tracking-[-0.02em]">{legend}</legend>
      <Segmented<T> label={legend} value={value} onChange={onChange} options={options} className="max-w-full flex-wrap" />
      <p id={hintId} className="mt-1.5 max-w-[60ch] text-label text-muted-foreground">
        {hint}
      </p>
    </fieldset>
  );
}

/** The part of Settings > Appearance that is kept in this browser rather than on the account. */
export function DisplaySettings() {
  const display = useDisplay();
  const [stored, setStored] = useState(true);
  const headingId = useId();
  const change = (patch: Partial<Display>) => setStored(storeDisplay(patch));

  return (
    <div role="group" aria-labelledby={headingId} className="space-y-6 border-t pt-6">
      <div>
        <h3 id={headingId} className="text-title-3">
          Reading and logs
        </h3>
        <p className="mt-1 max-w-[60ch] text-label text-muted-foreground">
          Saved in this browser only, so they do not follow you to other devices. They apply straight away. The public
          homepage has its own design, so some of them change little there.
        </p>
        <p role="status" className="max-w-[60ch] text-label text-destructive">
          {stored ? "" : "This browser would not save the choice. It applies until you reload the page."}
        </p>
      </div>

      <Choice<Typeface>
        legend="Typeface"
        hint="Egg never downloads a font for these. High legibility uses Atkinson Hyperlegible only if it is installed on this device, otherwise Verdana or a similar system font. Dyslexia-friendly adds letter and word spacing, and uses OpenDyslexic only if it is installed, otherwise Comic Sans MS or Verdana. Some browsers ignore fonts you installed yourself."
        value={display.typeface}
        onChange={(typeface) => change({ typeface })}
        options={[
          { value: "default", label: "Default" },
          { value: "legible", label: "High legibility" },
          { value: "dyslexia", label: "Dyslexia-friendly" },
        ]}
      />
      <Choice<TextSize>
        legend="Text size"
        hint="Larger sizes scale the text and the spacing around it. Text in charts and in the terminal stays the same size."
        value={display.textSize}
        onChange={(textSize) => change({ textSize })}
        options={[
          { value: "default", label: "Default" },
          { value: "large", label: "Large" },
          { value: "larger", label: "Larger" },
        ]}
      />
      <Choice<Contrast>
        legend="Contrast"
        hint="More draws quiet text in the full text colour and makes borders stronger. Device does the same when your system asks for more contrast."
        value={display.contrast}
        onChange={(contrast) => change({ contrast })}
        options={[
          { value: "system", label: "Device" },
          { value: "more", label: "More" },
        ]}
      />
      <Choice<Transparency>
        legend="Transparency"
        hint="Reduce turns off blur, makes see-through panels solid and dims the page more behind a dialog. Device follows your system setting, in browsers that report it."
        value={display.transparency}
        onChange={(transparency) => change({ transparency })}
        options={[
          { value: "system", label: "Device" },
          { value: "reduce", label: "Reduce" },
        ]}
      />
      <Choice<LogTime>
        legend="Log timestamps"
        hint="For build and runtime logs. Default shows build logs in your local time and runtime logs as the server wrote them. 24-hour and 12-hour use your local time. Relative shows how long ago each line was written; point at a line to see the exact time. Downloads and exports keep the server's timestamps, and so does runtime log search."
        value={display.logTime}
        onChange={(logTime) => change({ logTime })}
        options={[
          { value: "default", label: "Default" },
          { value: "24h", label: "24-hour" },
          { value: "12h", label: "12-hour" },
          { value: "utc", label: "ISO UTC" },
          { value: "relative", label: "Relative" },
        ]}
      />
    </div>
  );
}
