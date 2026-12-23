/** The Hewr mark. With `cuts` it shows progress: 0 is the uncut block, 2 is the finished H. */
export function Mark({ size = 20, cuts = 2 }: { size?: number; cuts?: 0 | 1 | 2 }) {
  return <span aria-hidden className="mark block shrink-0" data-cuts={cuts} style={{ width: size, height: size }} />;
}
