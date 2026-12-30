/**
 * Full-screen centered e-Malkhana key-animation loader.
 * Used ONLY during:
 *   1. Initial website boot / pre-open loading (before auth/data resolves)
 *   2. Offline / no-network state (!navigator.onLine)
 */
export function KeyLoader({ offline = false }: { offline?: boolean }) {
  return (
    <div
      className="emk-key-loader"
      role="status"
      aria-live="polite"
      aria-label={offline ? 'No network connection' : 'Loading e-Malkhana'}
    >
      <svg viewBox="60 100 948 320" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <g className="kl-all">
          <rect x="236" y="291" width="644" height="34" style={{ fill: 'var(--kl-key)', opacity: 0.18 }} />
          <rect className="kl-key kl-shaft" x="236" y="291" width="644" height="34" />
          <rect className="kl-key kl-t0" x="776" y="324" width="30" height="28" />
          <rect className="kl-key kl-t1" x="840" y="324" width="34" height="42" />
          <clipPath id="emk-kl-clip">
            <rect x="236" y="291" width="644" height="34" />
          </clipPath>
          <g clipPath="url(#emk-kl-clip)">
            <path className="kl-shine" d="M150 280H190L160 340H120Z" fill="#fff" opacity=".55" />
          </g>
          <path
            className="kl-ring"
            pathLength={100}
            d="M255 293A78 78 0 1 1 268 250H122"
            fill="none"
            stroke="var(--kl-key)"
            strokeWidth={34}
            strokeLinejoin="round"
          />
          <g className="kl-l kl-l0">
            <path transform="translate(300.0 270) scale(0.128 -0.128)" d="M857 702V0H686V421L529 0H391L233 422V0H62V702H264L461 216L656 702Z" />
          </g>
          <g className="kl-l kl-l1">
            <path transform="translate(417.5 270) scale(0.128 -0.128)" d="M274 566Q333 566 377.5 542.0Q422 518 446 479V558H617V0H446V79Q421 40 376.5 16.0Q332 -8 273 -8Q205 -8 149.0 27.5Q93 63 60.5 128.5Q28 194 28 280Q28 366 60.5 431.0Q93 496 149.0 531.0Q205 566 274 566ZM324 417Q273 417 237.5 380.5Q202 344 202 280Q202 216 237.5 178.5Q273 141 324 141Q375 141 410.5 178.0Q446 215 446 279Q446 343 410.5 380.0Q375 417 324 417Z" />
          </g>
          <g className="kl-l kl-l2">
            <path transform="translate(504.4 270) scale(0.128 -0.128)" d="M233 740V0H62V740Z" />
          </g>
          <g className="kl-l kl-l3">
            <path transform="translate(542.2 270) scale(0.128 -0.128)" d="M403 0 233 234V0H62V740H233V331L402 558H613L381 278L615 0Z" />
          </g>
          <g className="kl-l kl-l4">
            <path transform="translate(621.3 270) scale(0.128 -0.128)" d="M617 326V0H447V303Q447 359 418.0 390.0Q389 421 340 421Q291 421 262.0 390.0Q233 359 233 303V0H62V740H233V483Q259 520 304.0 542.0Q349 564 405 564Q501 564 559.0 500.5Q617 437 617 326Z" />
          </g>
          <g className="kl-l kl-l5">
            <path transform="translate(707.6 270) scale(0.128 -0.128)" d="M274 566Q333 566 377.5 542.0Q422 518 446 479V558H617V0H446V79Q421 40 376.5 16.0Q332 -8 273 -8Q205 -8 149.0 27.5Q93 63 60.5 128.5Q28 194 28 280Q28 366 60.5 431.0Q93 496 149.0 531.0Q205 566 274 566ZM324 417Q273 417 237.5 380.5Q202 344 202 280Q202 216 237.5 178.5Q273 141 324 141Q375 141 410.5 178.0Q446 215 446 279Q446 343 410.5 380.0Q375 417 324 417Z" />
          </g>
          <g className="kl-l kl-l6">
            <path transform="translate(794.5 270) scale(0.128 -0.128)" d="M617 326V0H447V303Q447 359 418.0 390.0Q389 421 340 421Q291 421 262.0 390.0Q233 359 233 303V0H62V740H233V484Q259 521 303.0 542.5Q347 564 402 564Q500 564 558.5 500.5Q617 437 617 326Z" />
          </g>
          <g className="kl-l kl-l7">
            <path transform="translate(880.7 270) scale(0.128 -0.128)" d="M274 566Q333 566 377.5 542.0Q422 518 446 479V558H617V0H446V79Q421 40 376.5 16.0Q332 -8 273 -8Q205 -8 149.0 27.5Q93 63 60.5 128.5Q28 194 28 280Q28 366 60.5 431.0Q93 496 149.0 531.0Q205 566 274 566ZM324 417Q273 417 237.5 380.5Q202 344 202 280Q202 216 237.5 178.5Q273 141 324 141Q375 141 410.5 178.0Q446 215 446 279Q446 343 410.5 380.0Q375 417 324 417Z" />
          </g>
        </g>
      </svg>
      <p className="kl-text">
        {offline ? 'No network' : 'Loading'}
        <i>.</i>
        <i>.</i>
        <i>.</i>
      </p>
    </div>
  );
}
