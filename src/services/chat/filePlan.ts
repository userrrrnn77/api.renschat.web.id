// src/services/chat/filePlan.ts

export function requestedFiles(text: string): string[] {
  const match =
    /^(?:(?:tolong|please)\s+)?(?:buat(?:kan)?|bikin(?:kan)?|create)\s+(?:files?|berkas)\s+(.+)$/iu.exec(
      text.trim(),
    );
  if (!match) return [];
  const list = match[1]!.split(/\s*(?:,|\bdan\b|\band\b)\s*/i);
  if (list.length < 2 || list.length > 6) return [];
  if (
    !list.every((name) =>
      /^[\w-]+\.(?:md|txt|csv|json|html|css|tsx?|jsx?)$/i.test(name),
    )
  )
    return [];
  return new Set(list).size === list.length ? list : [];
}

export function plannedName(args: string): string | undefined {
  try {
    const value = JSON.parse(args);
    return typeof value?.name === "string" ? value.name : undefined;
  } catch {
    return undefined;
  }
}
