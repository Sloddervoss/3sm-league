export function CalendarFlag({ flag }: { flag: string }) {
  if (!/^[🇦-🇿]{2}$/u.test(flag)) return null;
  const code = Array.from(flag, char => String.fromCharCode((char.codePointAt(0) ?? 0) - 0x1f1e6 + 97)).join("");
  return <img width="16" height="12" alt="" className="inline-block align-middle rounded-[2px]" src={`https://flagcdn.com/40x30/${code}.png`} onError={e => { e.currentTarget.hidden = true; }} />;
}
