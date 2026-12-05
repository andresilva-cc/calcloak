import { CodeBlock } from '@/components/code-block';

export type PreProps = Record<string, unknown> & { children?: React.ReactNode };

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Maps Shiki's <pre> (with its data-language / data-code) to the shared CodeBlock. */
export function codePre(overrides: Partial<Omit<React.ComponentProps<typeof CodeBlock>, 'children'>> = {}) {
  return function Pre(props: PreProps): React.ReactNode {
    return (
      <CodeBlock lang={str(props['data-language'])} code={str(props['data-code']) ?? ''} {...overrides}>
        {props.children}
      </CodeBlock>
    );
  };
}
