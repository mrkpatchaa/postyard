/** Top-left corners of the mark's 3×3 grid of inboxes; the last cell is the lit one. */
const CELLS: Array<[number, number]> = [
  [6, 6],
  [38, 6],
  [70, 6],
  [6, 38],
  [38, 38],
  [70, 38],
  [6, 70],
  [38, 70],
  [70, 70],
];

/**
 * The Postyard mark: a grid of inboxes with the newest one lit. Drawn in
 * `currentColor`, so it takes the theme's accent; the unlit cells are the same
 * colour, faded. public/favicon.svg is the same mark on its dark tile.
 */
export function BrandMark({ size = 16 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      {CELLS.map(([x, y], i) => (
        <rect
          key={i}
          x={x}
          y={y}
          width="24"
          height="24"
          rx="6"
          fill="currentColor"
          opacity={i === CELLS.length - 1 ? 1 : 0.3}
        />
      ))}
    </svg>
  );
}
