/** An alarm always has a symbol and words, never only a colour. */
export function AlarmTag({ text }: { text: string }) {
  return (
    <span className="alarm-tag">
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 0.5 11.8 11H0.2Z" /></svg>
      {text}
    </span>
  );
}
