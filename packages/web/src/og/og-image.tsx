// OG-image hex palette — @vercel/og cannot use CSS variables, so these are kept
// as named constants. Keep in sync with the design tokens in src/index.css.
const OG = {
  bgCanvas: '#0c0c14', // --color-canvas equivalent
  bgSurface: '#13131d', // --color-surface equivalent
  textPrimary: '#eeeef0', // --color-primary equivalent
  textSecondary: '#9898b0', // --color-secondary equivalent
  borderSubtle: '#2e2e44', // --color-subtle equivalent
  accent: '#5bb0cc', // --color-accent equivalent
  mid: '#7c9ef5', // mid-gradient stop
  violet: '#a78bfa', // --color-violet equivalent
  dotGrid: 'rgba(90,90,114,0.08)',
};

export const config = { width: 1200, height: 630 };

export default function OGImage() {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        background: OG.bgCanvas,
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* Dot grid */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage:
            `radial-gradient(circle, ${OG.dotGrid} 1.5px, transparent 1.5px)`,
          backgroundSize: '28px 28px',
        }}
      />

      {/* Ambient glow */}
      <div
        style={{
          position: 'absolute',
          top: '50%',
          left: '50%',
          transform: 'translate(-50%, -50%)',
          width: '900px',
          height: '600px',
          background:
            `radial-gradient(ellipse, ${OG.accent}0f 0%, ${OG.mid}08 40%, transparent 70%)`,
          borderRadius: '50%',
        }}
      />

      {/* Content */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          position: 'relative',
          zIndex: 1,
        }}
      >
        {/* Primary row: mark + name */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            gap: '32px',
          }}
        >
          {/* Logo mark — accent teal (Tier 2) */}
          <div
            style={{
              position: 'relative',
              width: '94px',
              height: '90px',
              flexShrink: 0,
            }}
          >
            <div
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '65px',
                height: '65px',
                borderRadius: '16px',
                background: OG.accent,
              }}
            />
            <div
              style={{
                position: 'absolute',
                top: '25px',
                left: '29px',
                width: '65px',
                height: '65px',
                borderRadius: '16px',
                background: OG.textPrimary,
              }}
            />
          </div>

          {/* Product name */}
          <div
            style={{
              fontSize: '120px',
              fontWeight: 700,
              color: OG.textPrimary,
              letterSpacing: '-0.035em',
              lineHeight: 1,
              fontFamily: '\'Plus Jakarta Sans\', -apple-system, sans-serif',
            }}
          >
            Calcloak
          </div>
        </div>

        {/* Gradient underline bar */}
        <div
          style={{
            width: '780px',
            height: '5px',
            marginTop: '28px',
            marginBottom: '28px',
            borderRadius: '2px',
            background: `linear-gradient(90deg, ${OG.accent} 0%, ${OG.mid} 50%, ${OG.violet} 100%)`,
          }}
        />

        {/* Tagline */}
        <div
          style={{
            fontSize: '38px',
            fontWeight: 400,
            color: OG.textSecondary,
            textAlign: 'center',
            lineHeight: 1.3,
            fontFamily: '\'Inter\', -apple-system, sans-serif',
            marginBottom: '40px',
          }}
        >
          Block your time. Not your privacy.
        </div>

        {/* Feature pills */}
        <div
          style={{
            display: 'flex',
            gap: '16px',
          }}
        >
          {['Google & Microsoft', 'Busy blocks only', 'Open source'].map(
            label => (
              <div
                key={label}
                style={{
                  padding: '10px 28px',
                  borderRadius: '9999px',
                  border: `1px solid ${OG.borderSubtle}`,
                  background: OG.bgSurface,
                  color: OG.textSecondary,
                  fontSize: '20px',
                  fontWeight: 500,
                  fontFamily: '\'Inter\', -apple-system, sans-serif',
                }}
              >
                {label}
              </div>
            ),
          )}
        </div>
      </div>
    </div>
  );
}
