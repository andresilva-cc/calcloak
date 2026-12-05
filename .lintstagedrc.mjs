export default {
  '*.{ts,tsx}': (files) =>
    `node --max-old-space-size=4096 ./node_modules/eslint/bin/eslint.js --fix --cache --cache-location node_modules/.cache/eslint/ ${files.join(' ')}`,
  '*.{json,md}': 'prettier --write',
};
