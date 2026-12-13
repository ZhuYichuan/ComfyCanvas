import { useEffect, useRef } from "react";
import * as THREE from "three";

import { cn } from "@/lib/utils";
import { type ThemeName, useThemeStore } from "@/stores/use-theme-store";

export type StructureFlowOptions = {
    speed: number;
    pointSize: number;
    opacity: number;
    maskStart: number;
    maskSolid: number;
};

export const STRUCTURE_FLOW_DEFAULTS: StructureFlowOptions = {
    speed: 1,
    pointSize: 0.08,
    opacity: 0.4,
    maskStart: 0.2,
    maskSolid: 0.5,
};

export function createStructureFlowRenderer(
    canvas: HTMLCanvasElement,
    getOptions: () => StructureFlowOptions,
    getTheme: () => ThemeName = () => "dark",
) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.z = 30;
    camera.position.y = 5;

    const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

    const geometry = new THREE.BufferGeometry();
    const count = 15000;
    const positions = new Float32Array(count * 3);
    const radius = 25;
    for (let index = 0; index < count; index += 1) {
        const u = Math.random();
        Math.random();
        const theta = u * 2 * Math.PI;
        const phi = Math.acos(Math.random() * 0.8 + 0.2);
        positions[index * 3] = radius * Math.sin(phi) * Math.cos(theta);
        positions[index * 3 + 1] = radius * Math.cos(phi) - 20;
        positions[index * 3 + 2] = radius * Math.sin(phi) * Math.sin(theta);
    }
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));

    const material = new THREE.PointsMaterial({
        size: 0.08,
        color: 0xffffff,
        transparent: true,
        opacity: 0.4,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
    });
    const particles = new THREE.Points(geometry, material);
    scene.add(particles);

    return {
        resize(width: number, height: number) {
            camera.aspect = width / Math.max(1, height);
            camera.updateProjectionMatrix();
            renderer.setSize(width, height, false);
        },
        render() {
            const options = getOptions();
            const isDark = getTheme() === "dark";
            const targetBlending = isDark ? THREE.AdditiveBlending : THREE.NormalBlending;

            particles.rotation.y += 0.0008 * options.speed;
            particles.rotation.z += 0.0002 * options.speed;
            material.color.setHex(isDark ? 0xffffff : 0x1c1917);
            material.size = options.pointSize;
            material.opacity = isDark ? options.opacity : Math.min(1, options.opacity * 0.9);
            if (material.blending !== targetBlending) {
                material.blending = targetBlending;
                material.needsUpdate = true;
            }
            renderer.render(scene, camera);
        },
        dispose() {
            geometry.dispose();
            material.dispose();
            renderer.dispose();
        },
    };
}

export type StructureFlowBackgroundProps = Partial<StructureFlowOptions> & {
    className?: string;
};

export function StructureFlowBackground({ className = "", ...props }: StructureFlowBackgroundProps) {
    const hostRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const theme = useThemeStore((state) => state.theme);
    const optionsRef = useRef({ ...STRUCTURE_FLOW_DEFAULTS, ...props });
    optionsRef.current = { ...STRUCTURE_FLOW_DEFAULTS, ...props };
    const themeRef = useRef<ThemeName>(theme);
    themeRef.current = theme;

    useEffect(() => {
        const host = hostRef.current;
        const canvas = canvasRef.current;
        if (!host || !canvas) return undefined;

        let renderer: ReturnType<typeof createStructureFlowRenderer> | null = null;
        try {
            renderer = createStructureFlowRenderer(
                canvas,
                () => optionsRef.current,
                () => themeRef.current,
            );
        } catch {
            return undefined;
        }

        let frame = 0;
        let visible = true;

        const syncAnimation = () => {
            if (visible && !document.hidden) {
                if (!frame) frame = requestAnimationFrame(tick);
            } else if (frame) {
                cancelAnimationFrame(frame);
                frame = 0;
            }
        };

        const tick = () => {
            if (!renderer) return;
            renderer.render();
            frame = visible && !document.hidden ? requestAnimationFrame(tick) : 0;
        };

        const resize = () => {
            if (!renderer) return;
            const bounds = host.getBoundingClientRect();
            if (bounds.width > 0 && bounds.height > 0) {
                renderer.resize(bounds.width, bounds.height);
                renderer.render();
            }
        };

        const resizeObserver = new ResizeObserver(resize);
        const intersection = new IntersectionObserver(([entry]) => {
            visible = entry?.isIntersecting ?? true;
            syncAnimation();
        });

        resizeObserver.observe(host);
        intersection.observe(host);
        document.addEventListener("visibilitychange", syncAnimation);
        resize();
        syncAnimation();

        return () => {
            if (frame) cancelAnimationFrame(frame);
            resizeObserver.disconnect();
            intersection.disconnect();
            document.removeEventListener("visibilitychange", syncAnimation);
            renderer?.dispose();
        };
    }, []);

    const options = optionsRef.current;
    const mask = `linear-gradient(to bottom, transparent ${options.maskStart * 100}%, black ${options.maskSolid * 100}%, black 100%)`;

    return (
        <div
            ref={hostRef}
            className={cn("threeui-background structure-flow pointer-events-none overflow-hidden", className)}
            style={{ opacity: 0.8, WebkitMaskImage: mask, maskImage: mask }}
        >
            <canvas ref={canvasRef} className="block h-full w-full" />
        </div>
    );
}
