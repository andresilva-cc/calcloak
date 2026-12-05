/** Single source for public URLs. */
export const GITHUB_URL = 'https://github.com/andresilva-cc/calcloak';
export const SITE_URL = 'https://calcloak.com';

export const SITE_NAME = 'Calcloak';
export const SITE_TITLE = 'Calcloak: open-source, self-hosted calendar privacy';
export const SITE_DESCRIPTION
  = 'Calcloak copies your personal calendars into your work calendar as busy blocks. Colleagues see you’re unavailable, never why. Open source and self-hosted.';

export const GIT_CLONE_URL = `${GITHUB_URL}.git`;
export const LICENSE_NAME = 'AGPL-3.0';

/** Link to a file or folder on the default branch. */
export function githubBlobUrl(repoPath: string): string {
  return `${GITHUB_URL}/blob/main/${repoPath}`;
}

export function githubTreeUrl(repoPath: string): string {
  return `${GITHUB_URL}/tree/main/${repoPath}`;
}

export const LICENSE_URL = githubBlobUrl('LICENSE');

export const OG_IMAGE = {
  url: '/og-image.png',
  width: 1200,
  height: 630,
  alt: 'Calcloak: Block your time. Not your privacy. Google & Microsoft, busy blocks only, open source.',
};
