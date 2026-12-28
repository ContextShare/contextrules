export function draftId(owner: string, project: string, source: {
  repository: string; path: string; digest: string; workspaceId?: string;
}): string;
export function ruleHash(value: string): string;
export function ruleTextIssue(value: unknown): 'INVALID_TEXT' | 'SECRET_DETECTED' | 'EXECUTABLE_CONTENT' | null;
export function validFile(value: unknown, pattern?: boolean): boolean;
