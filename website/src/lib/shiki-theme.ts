import type { ThemeRegistration } from 'shiki';

// Calcloak syntax theme. Colours point at the design tokens, so code can't drift from the site.
// Every foreground is at least 4.5:1 on `surface` (comments: 5.31:1).
const c = (token: string) => `var(--color-${token})`;

export const calcloakTheme: ThemeRegistration = {
  name: 'calcloak',
  type: 'dark',
  colors: { 'editor.background': c('surface'), 'editor.foreground': c('primary') },
  tokenColors: [
    { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: c('muted') } },
    { scope: ['keyword', 'storage', 'keyword.control'], settings: { foreground: c('error-foreground') } },
    { scope: ['keyword.operator', 'punctuation', 'meta.brace', 'constant.other.option'], settings: { foreground: c('secondary') } },
    // The SQL grammar tags column names like `role` as keyword.other.sql; keep them plain.
    { scope: ['keyword.other.sql'], settings: { foreground: c('primary') } },
    { scope: ['string', 'string.template'], settings: { foreground: c('success') } },
    // Bash marks every bare argument as a string; without this whole command lines turn green.
    { scope: ['string.unquoted.argument.shell', 'string.unquoted.shell', 'property.value.dotenv'], settings: { foreground: c('primary') } },
    {
      scope: ['constant.numeric', 'constant.language', 'constant.character.escape', 'variable.other.normal.shell',
        'variable.other.constant', 'variable.language', 'support.variable', 'entity.name.type', 'entity.name.class',
        'support.type', 'entity.other.attribute-name'],
      settings: { foreground: c('warning') },
    },
    {
      scope: ['entity.name.function', 'support.function', 'entity.name.command', 'entity.name.tag',
        'support.type.property-name', 'variable.key.dotenv', 'variable.other.assignment.shell'],
      settings: { foreground: c('accent') },
    },
    { scope: ['variable', 'variable.parameter', 'variable.other.readwrite', 'meta.object-literal.key'], settings: { foreground: c('primary') } },
  ],
};
