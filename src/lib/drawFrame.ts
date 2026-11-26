export type FrameStyle = 'none' | 'glass-light' | 'glass-dark' | 'inset-light' | 'inset-dark' | 'outline' | 'border' | 'liquid';

/**
 * Draws a frame (shots.so style) on the image rect. Shared by the crop previews and the exports,
 * so the preview shows exactly what gets saved.
 */
export function drawFrame(
  ctx: CanvasRenderingContext2D,
  style: FrameStyle,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  borderWidth: number,
  borderColor: string
): void {
  if (style === 'none') return;

  const bw = borderWidth;
  // Strokes sit inside the rect: inset by half the line width, radius shrunk to match.
  const stroke = (lineWidth: number, inset: number, r: number) => {
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    if (r > 0) ctx.roundRect(x + inset, y + inset, w - inset * 2, h - inset * 2, r);
    else ctx.rect(x + inset, y + inset, w - inset * 2, h - inset * 2);
    ctx.stroke();
  };
  const innerRadius = Math.max(0, radius - bw / 2);

  ctx.save();
  switch (style) {
    case 'glass-light':
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
      stroke(bw, bw / 2, innerRadius);
      break;
    case 'glass-dark':
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
      stroke(bw, bw / 2, innerRadius);
      break;
    case 'inset-light':
    case 'inset-dark':
      ctx.shadowColor = style === 'inset-light' ? 'rgba(0, 0, 0, 0.2)' : 'rgba(0, 0, 0, 0.5)';
      ctx.shadowBlur = bw * 1.5;
      ctx.shadowOffsetX = bw * 0.5;
      ctx.shadowOffsetY = bw * 0.5;
      ctx.strokeStyle = style === 'inset-light' ? 'rgba(255, 255, 255, 0.4)' : 'rgba(0, 0, 0, 0.3)';
      stroke(bw, bw / 2, innerRadius);
      break;
    case 'outline':
      ctx.strokeStyle = borderColor;
      stroke(1, 0.5, radius);
      break;
    case 'border':
      ctx.strokeStyle = borderColor;
      stroke(bw, bw / 2, innerRadius);
      break;
    case 'liquid': {
      const gradient = ctx.createLinearGradient(x, y, x + w, y + h);
      gradient.addColorStop(0, '#f97316');
      gradient.addColorStop(0.5, '#eab308');
      gradient.addColorStop(1, '#f97316');
      ctx.shadowColor = '#f97316';
      ctx.shadowBlur = bw * 2;
      ctx.strokeStyle = gradient;
      stroke(bw, bw / 2, innerRadius);
      break;
    }
  }
  ctx.restore();
}
