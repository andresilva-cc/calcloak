// New accounts wait for admin approval (or an invite code) unless the operator
// explicitly sets INVITE_ONLY_REGISTRATION=false. Any other value keeps the gate on.
export function isInviteOnlyRegistration(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['INVITE_ONLY_REGISTRATION']?.trim().toLowerCase() !== 'false';
}
