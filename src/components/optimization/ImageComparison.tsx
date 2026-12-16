import { useState, useReducer, useRef, useEffect, useCallback } from 'react';
import { ChevronsLeftRight, ZoomIn, ZoomOut, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface ImageComparisonProps {
    originalUrl: string;
    optimizedUrl: string;
    originalSize?: number;
    optimizedSize?: number;
    className?: string;
    enableZoom?: boolean;
}

type ZoomPanState = {
    scale: number;
    position: { x: number; y: number };
    isPanning: boolean;
    startPan: { x: number; y: number };
};

type ZoomPanAction =
    | { type: 'PAN_START'; clientX: number; clientY: number; positionX: number; positionY: number }
    | { type: 'PAN_MOVE'; clientX: number; clientY: number }
    | { type: 'PAN_END' }
    | { type: 'ZOOM'; scale: number }
    | { type: 'RESET' };

const initialZoomPanState: ZoomPanState = {
    scale: 1,
    position: { x: 0, y: 0 },
    isPanning: false,
    startPan: { x: 0, y: 0 },
};

function zoomPanReducer(state: ZoomPanState, action: ZoomPanAction): ZoomPanState {
    switch (action.type) {
        case 'PAN_START':
            return {
                ...state,
                isPanning: true,
                startPan: {
                    x: action.clientX - action.positionX,
                    y: action.clientY - action.positionY,
                },
            };
        case 'PAN_MOVE':
            return {
                ...state,
                position: {
                    x: action.clientX - state.startPan.x,
                    y: action.clientY - state.startPan.y,
                },
            };
        case 'PAN_END':
            return {
                ...state,
                isPanning: false,
            };
        case 'ZOOM':
            return {
                ...state,
                scale: action.scale,
                position: action.scale <= 1 ? { x: 0, y: 0 } : state.position,
            };
        case 'RESET':
            return {
                ...state,
                scale: 1,
                position: { x: 0, y: 0 },
                isPanning: false,
            };
        default:
            return state;
    }
}

export default function ImageComparison({
    originalUrl,
    optimizedUrl,
    className = '',
    enableZoom = false,
}: ImageComparisonProps) {
    const [sliderPosition, setSliderPosition] = useState(50);
    const [isDraggingSlider, setIsDraggingSlider] = useState(false);

    // Zoom & Pan State
    const [zoomPan, dispatch] = useReducer(zoomPanReducer, initialZoomPanState);
    const { scale, position, isPanning } = zoomPan;

    const containerRef = useRef<HTMLDivElement>(null);

    // True pixel zoom. `scale` multiplies the fitted size, so "100%" (one pixel of the exported file on one
    // physical screen pixel) depends on the file's real size, the viewport and devicePixelRatio (2 on Retina).
    const [natural, setNatural] = useState({ optimized: { w: 0, h: 0 }, original: { w: 0, h: 0 } });
    const [viewport, setViewport] = useState({ w: 0, h: 0 });
    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        const observer = new ResizeObserver(() => setViewport({ w: el.clientWidth, h: el.clientHeight }));
        observer.observe(el);
        return () => observer.disconnect();
    }, []);
    const dpr = window.devicePixelRatio || 1;
    const { w: fileW, h: fileH } = natural.optimized;
    const fitScale = fileW && viewport.w ? Math.min(viewport.w / fileW, viewport.h / fileH) : 0;
    const pixelZoom = fitScale ? scale * fitScale * dpr : 0; // 1 = 100%
    const scaleForZoom = (zoom: number) => (fitScale ? zoom / (fitScale * dpr) : 1);
    const minScale = Math.min(1, scaleForZoom(1));
    const maxScale = Math.max(8, scaleForZoom(4));
    // At 100%, 200%… show the file's pixels as they are: Chromium's smoothing would add blur of its own.
    // In between (and when fitted) smoothing stays on, or pixels would be duplicated unevenly.
    const sameSize = natural.original.w === fileW && natural.original.h === fileH;
    const wholeZoom = pixelZoom >= 0.995 && Math.abs(pixelZoom - Math.round(pixelZoom)) < 0.005;
    const pixelated = wholeZoom ? ('pixelated' as const) : undefined;
    // Whole device pixels, or a 1:1 image lands between pixels and gets resampled.
    const transform = `translate(${Math.round(position.x * dpr) / dpr}px, ${Math.round(position.y * dpr) / dpr}px) scale(${scale})`;

    // Slider Logic
    const handleSliderMove = useCallback((clientX: number) => {
        if (containerRef.current) {
            const rect = containerRef.current.getBoundingClientRect();
            const x = Math.max(0, Math.min(clientX - rect.left, rect.width));
            const percentage = (x / rect.width) * 100;
            setSliderPosition(percentage);
        }
    }, []);

    // Pressing on the image: pan only when zoomed in (there is nothing to pan at 100%);
    // otherwise move the before/after divider to the pointer, like any comparison slider.
    const canPan = enableZoom && scale > 1;
    const handlePointerDown = (target: EventTarget, clientX: number, clientY: number) => {
        if ((target as HTMLElement).closest('.slider-handle, .zoom-controls')) return;
        if (canPan) {
            dispatch({ type: 'PAN_START', clientX, clientY, positionX: position.x, positionY: position.y });
            return;
        }
        setIsDraggingSlider(true);
        handleSliderMove(clientX);
    };

    const handlePanMove = useCallback((clientX: number, clientY: number) => {
        if (!enableZoom) return;
        dispatch({ type: 'PAN_MOVE', clientX, clientY });
    }, [enableZoom]);

    // Global Mouse/Touch Handlers
    useEffect(() => {
        const handleMouseMove = (e: MouseEvent) => {
            if (isDraggingSlider) {
                handleSliderMove(e.clientX);
                e.preventDefault(); // Prevent selection
            } else if (isPanning && enableZoom) {
                handlePanMove(e.clientX, e.clientY);
                e.preventDefault();
            }
        };

        const handleTouchMove = (e: TouchEvent) => {
            if (isDraggingSlider) {
                handleSliderMove(e.touches[0].clientX);
            } else if (isPanning && enableZoom) {
                handlePanMove(e.touches[0].clientX, e.touches[0].clientY);
            }
        };

        const handleUp = () => {
            setIsDraggingSlider(false);
            dispatch({ type: 'PAN_END' });
        };

        if (isDraggingSlider || (isPanning && enableZoom)) {
            window.addEventListener('mousemove', handleMouseMove);
            window.addEventListener('mouseup', handleUp);
            window.addEventListener('touchmove', handleTouchMove, { passive: false });
            window.addEventListener('touchend', handleUp);
        }

        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleUp);
            window.removeEventListener('touchmove', handleTouchMove);
            window.removeEventListener('touchend', handleUp);
        };
    }, [isDraggingSlider, isPanning, handleSliderMove, handlePanMove, enableZoom]);

    // Zoom Logic
    const handleWheel = (e: React.WheelEvent) => {
        if (!enableZoom) return;
        e.preventDefault();
        e.stopPropagation();

        const delta = -e.deltaY;
        const zoomFactor = 0.1;
        const newScale = Math.min(Math.max(minScale, scale * (delta > 0 ? 1 + zoomFactor : 1 - zoomFactor)), maxScale);

        dispatch({ type: 'ZOOM', scale: newScale });
    };

    const resetZoom = () => {
        dispatch({ type: 'RESET' });
    };

    return (
        <div
            ref={containerRef}
            role="application"
            aria-label="Image comparison slider"
            tabIndex={0}
            className={`relative w-full h-full select-none overflow-hidden group ${className} ${canPan ? (isPanning ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-ew-resize'}`}
            onWheel={handleWheel}
            onMouseDown={(e) => handlePointerDown(e.target, e.clientX, e.clientY)}
            onTouchStart={(e) => handlePointerDown(e.target, e.touches[0].clientX, e.touches[0].clientY)}
        >
            {/* Optimized Image (Background - "After") */}
            <div
                className="absolute inset-0 w-full h-full flex items-center justify-center pointer-events-none"
                style={{
                    transform,
                    transition: isPanning ? 'none' : 'transform 0.1s ease-out'
                }}
            >
                <img
                    src={optimizedUrl}
                    alt="Imagem optimizada"
                    className="w-full h-full object-contain"
                    style={{ imageRendering: pixelated }}
                    onLoad={(e) => {
                        const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                        setNatural(n => ({ ...n, optimized: { w, h } }));
                    }}
                    draggable={false}
                />
            </div>

            {/* Label After */}
            <div className="absolute top-4 right-4 bg-black/50 backdrop-blur-md text-white text-xs font-medium px-2 py-1 rounded pointer-events-none z-10">
                After
            </div>

            {/* Original Image (Foreground - "Before") - Clipped */}
            <div
                className="absolute top-0 left-0 w-full h-full overflow-hidden pointer-events-none"
                style={{ clipPath: `inset(0 ${100 - sliderPosition}% 0 0)` }}
            >
                <div
                    className="absolute inset-0 w-full h-full flex items-center justify-center"
                    style={{
                        transform,
                        transition: isPanning ? 'none' : 'transform 0.1s ease-out'
                    }}
                >
                    <img
                        src={originalUrl}
                        alt="Imagem original"
                        className="w-full h-full object-contain"
                        style={{ imageRendering: sameSize ? pixelated : undefined }}
                        onLoad={(e) => {
                            const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                            setNatural(n => ({ ...n, original: { w, h } }));
                        }}
                        draggable={false}
                    />
                </div>

                {/* Label Before */}
                <div className="absolute top-4 left-4 bg-black/50 backdrop-blur-md text-white text-xs font-medium px-2 py-1 rounded z-10">
                    Before
                </div>
            </div>

            {/* Slider Handle */}
            <div
                role="slider"
                tabIndex={0}
                aria-label="Comparison slider"
                aria-valuenow={Math.round(sliderPosition)}
                aria-valuemin={0}
                aria-valuemax={100}
                className="slider-handle absolute top-0 bottom-0 w-1 bg-white cursor-ew-resize z-20 shadow-[0_0_10px_rgba(0,0,0,0.5)] hover:bg-primary/50 transition-colors"
                style={{ left: `${sliderPosition}%` }}
                onMouseDown={(e) => {
                    e.stopPropagation(); // Prevent pan start
                    setIsDraggingSlider(true);
                    handleSliderMove(e.clientX);
                }}
                onTouchStart={(e) => {
                    e.stopPropagation();
                    setIsDraggingSlider(true);
                    handleSliderMove(e.touches[0].clientX);
                }}
                onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft') { e.preventDefault(); setSliderPosition(p => Math.max(0, p - 1)); }
                    else if (e.key === 'ArrowRight') { e.preventDefault(); setSliderPosition(p => Math.min(100, p + 1)); }
                }}
            >
                <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-8 h-8 bg-white rounded-full shadow-lg flex items-center justify-center text-primary hover:scale-110 transition-transform">
                    <ChevronsLeftRight className="w-4 h-4" />
                </div>
            </div>

            {/* Zoom Controls */}
            {enableZoom && (
                <div className="zoom-controls absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-black/50 backdrop-blur-md p-1.5 rounded-full z-30 opacity-0 group-hover:opacity-100 transition-opacity">
                    <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-white hover:bg-white/20 rounded-full"
                        onClick={(e) => { e.stopPropagation(); dispatch({ type: 'ZOOM', scale: Math.max(minScale, scale / 1.5) }); }}
                    >
                        <ZoomOut className="w-4 h-4" />
                    </Button>
                    <span
                        className="text-white text-xs font-medium w-12 text-center select-none"
                        title={fileW ? `Exported file: ${fileW}×${fileH} px. 100% = one file pixel per screen pixel.` : undefined}
                    >
                        {pixelZoom ? `${Math.round(pixelZoom * 100)}%` : 'Fit'}
                    </span>
                    <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-white hover:bg-white/20 rounded-full"
                        onClick={(e) => { e.stopPropagation(); dispatch({ type: 'ZOOM', scale: Math.min(maxScale, scale * 1.5) }); }}
                    >
                        <ZoomIn className="w-4 h-4" />
                    </Button>
                    <div className="w-px h-4 bg-white/20 mx-1" />
                    {[1, 2].map(zoom => (
                        <Button
                            key={zoom}
                            variant="ghost"
                            size="sm"
                            className={`h-8 px-2 text-xs text-white hover:bg-white/20 rounded-full ${Math.abs(pixelZoom - zoom) < 0.005 ? 'bg-white/20' : ''}`}
                            onClick={(e) => { e.stopPropagation(); dispatch({ type: 'ZOOM', scale: scaleForZoom(zoom) }); }}
                            title={`${zoom * 100}%: real pixels of the exported file`}
                        >
                            {zoom * 100}%
                        </Button>
                    ))}
                    <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-white hover:bg-white/20 rounded-full"
                        onClick={(e) => { e.stopPropagation(); resetZoom(); }}
                        title="Fit to window"
                    >
                        <RotateCcw className="w-3 h-3" />
                    </Button>
                </div>
            )}
        </div>
    );
}
