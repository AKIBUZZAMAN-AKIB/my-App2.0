"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { cva, type VariantProps } from "class-variance-authority";
import { X } from "lucide-react";
import { type HTMLAttributes, type PointerEvent as ReactPointerEvent, useCallback, useRef } from "react";
import { cn } from "@/lib/utils";

const Modal = DialogPrimitive.Root;
const ModalTrigger = DialogPrimitive.Trigger;
const ModalClose = DialogPrimitive.Close;
const ModalPortal = DialogPrimitive.Portal;

const ModalOverlay = (props: DialogPrimitive.DialogOverlayProps) => {
	return (
		<DialogPrimitive.Overlay
			{...props}
			className={cn(
				"mc-sheet-backdrop fixed inset-0 z-50",
				"data-[state=open]:animate-in data-[state=closed]:animate-out",
				"data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
				props.className,
			)}
		/>
	);
};

const ModalVariants = cva(
	cn(
		"fixed z-50 gap-4 bg-background p-4 pt-6 sm:p-6 shadow-lg transition ease-in-out",
		"pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-6 overscroll-contain",
		"data-[state=open]:animate-in data-[state=closed]:animate-out",
		"data-[state=closed]:duration-300 data-[state=open]:duration-500 flex flex-col overflow-hidden",
		"lg:left-[50%] lg:top-[50%] lg:w-full lg:max-w-lg lg:translate-x-[-50%] lg:translate-y-[-50%]",
		"lg:border lg:duration-200 lg:data-[state=open]:animate-in lg:data-[state=closed]:animate-out",
		"lg:data-[state=closed]:fade-out-0 lg:data-[state=open]:fade-in-0",
		"lg:data-[state=closed]:zoom-out-95 lg:data-[state=open]:zoom-in-95 lg:rounded-xl",
	),
	{
		variants: {
			side: {
				top: "inset-x-0 top-0 border-b rounded-b-xl max-h-[80dvh] lg:h-fit data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top",
				bottom:
					"inset-x-0 bottom-0 border-t lg:h-fit max-h-[92dvh] lg:max-h-[85dvh] rounded-t-2xl data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
				left: "inset-y-0 left-0 h-full lg:h-fit w-3/4 border-r rounded-r-xl data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left sm:max-w-sm",
				right:
					"inset-y-0 right-0 h-full lg:h-fit w-3/4 border-l rounded-l-xl data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right sm:max-w-sm",
			},
		},
		defaultVariants: {
			side: "bottom",
		},
	},
);

type ModalContentProps = DialogPrimitive.DialogContentProps &
	VariantProps<typeof ModalVariants>;

/** Below lg a bottom sheet is draggable by its handle and header: up to full height, down to
 *  half height, and further down (or a quick flick down) closes it. Its content scrolls inside. */
const DESKTOP = "(min-width: 1024px)";
const INTERACTIVE = "button, a, input, textarea, select, label, [role='button'], [contenteditable='true']";

function useSheetDrag(enabled: boolean) {
	const sheetRef = useRef<HTMLDivElement>(null);
	const closeRef = useRef<HTMLButtonElement>(null);
	const drag = useRef<{ id: number; y0: number; h0: number; full: number; last: number; t: number; v: number } | null>(null);

	const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
		const sheet = sheetRef.current;
		if (!enabled || !sheet || e.button !== 0) return;
		if (typeof window !== "undefined" && window.matchMedia?.(DESKTOP).matches) return;
		const target = e.target as HTMLElement;
		const zone = target.closest("[data-sheet-drag]");
		if (!zone || !sheet.contains(zone)) return;
		if (!target.closest("[data-sheet-handle]") && target.closest(INTERACTIVE)) return;
		const h0 = sheet.getBoundingClientRect().height;
		const maxH = parseFloat(getComputedStyle(sheet).maxHeight);
		const full = Number.isFinite(maxH) && maxH > 0 ? maxH : window.innerHeight * 0.92;
		drag.current = { id: e.pointerId, y0: e.clientY, h0, full, last: e.clientY, t: performance.now(), v: 0 };
		sheet.setPointerCapture?.(e.pointerId);
		sheet.style.transition = "none";
	}, [enabled]);

	const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
		const d = drag.current;
		const sheet = sheetRef.current;
		if (!d || !sheet || e.pointerId !== d.id) return;
		e.preventDefault();
		const now = performance.now();
		d.v = (e.clientY - d.last) / Math.max(1, now - d.t);
		d.last = e.clientY;
		d.t = now;
		const dy = e.clientY - d.y0;
		const half = Math.min(d.h0, d.full * 0.5);
		const h = d.h0 - dy;
		if (h >= half) {
			sheet.style.height = `${Math.min(d.full, h)}px`;
			sheet.style.transform = "";
		} else {
			sheet.style.height = `${half}px`;
			sheet.style.transform = `translateY(${half - h}px)`;
		}
	}, []);

	const onPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
		const d = drag.current;
		const sheet = sheetRef.current;
		if (!d || !sheet || e.pointerId !== d.id) return;
		drag.current = null;
		sheet.releasePointerCapture?.(e.pointerId);
		const rect = sheet.getBoundingClientRect();
		const offset = new DOMMatrixReadOnly(getComputedStyle(sheet).transform === "none" ? undefined : getComputedStyle(sheet).transform).m42;
		const visible = rect.height - offset;
		sheet.style.transition = "height 220ms ease, transform 220ms ease";
		// A tap without a drag changes nothing.
		if (Math.abs(e.clientY - d.y0) < 4) {
			sheet.style.transform = "";
			return;
		}
		const half = Math.min(d.h0, d.full * 0.5);
		if (d.v > 0.8 || visible < half * 0.6) {
			sheet.style.transform = "translateY(100%)";
			window.setTimeout(() => closeRef.current?.click(), 180);
			return;
		}
		const snaps = d.h0 < d.full * 0.5 ? [d.h0] : [d.full * 0.5, d.full];
		const aim = visible - d.v * 150;
		const snap = snaps.reduce((a, b) => (Math.abs(b - aim) < Math.abs(a - aim) ? b : a));
		sheet.style.height = `${snap}px`;
		sheet.style.transform = "";
	}, []);

	return { sheetRef, closeRef, handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp } };
}

const ModalContent = ({
	side = "bottom",
	className,
	children,
	...props
}: ModalContentProps) => {
	const isBottom = (side ?? "bottom") === "bottom";
	const { sheetRef, closeRef, handlers } = useSheetDrag(isBottom);
	return (
		<ModalPortal>
			<ModalOverlay />
			<DialogPrimitive.Content
				data-mn-sheet={side ?? "bottom"}
				{...props}
				ref={sheetRef}
				{...(isBottom ? handlers : {})}
				aria-describedby="responsive-modal-description"
				className={cn(ModalVariants({ side }), className)}
			>
				{isBottom && (
					<div
						aria-hidden
						data-sheet-drag
						data-sheet-handle
						className="absolute inset-x-0 top-0 z-20 flex h-6 cursor-grab touch-none justify-center pt-2 lg:hidden"
					>
						<div className="h-1.5 w-10 rounded-full bg-muted-foreground/30" />
					</div>
				)}
				{/* The content scrolls here; the handle and the close button stay put above it,
				    and ModalHeader sticks to the top of this scroller. */}
				<div
					data-sheet-scroll
					className="-mx-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden overscroll-contain px-4 sm:-mx-6 sm:px-6 [-webkit-overflow-scrolling:touch]"
				>
					{children}
				</div>
				<ModalClose
					ref={closeRef}
					className="absolute right-2 top-2 z-30 flex size-10 items-center justify-center lg:size-auto lg:right-4 lg:top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-secondary"
				>
					<X className="h-4 w-4" />
					<span className="sr-only">Close</span>
				</ModalClose>
			</DialogPrimitive.Content>
		</ModalPortal>
	);
};

const ModalHeader = (props: HTMLAttributes<HTMLDivElement>) => (
	<div
		data-sheet-drag
		{...props}
		className={cn(
			"sticky top-0 z-10 flex shrink-0 touch-none flex-col space-y-2 bg-background pb-1 text-center sm:text-left lg:touch-auto",
			props.className,
		)}
	/>
);

const ModalFooter = (props: HTMLAttributes<HTMLDivElement>) => (
	<div
		{...props}
		className={cn(
			"flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2",
			props.className,
		)}
	/>
);

const ModalTitle = (props: DialogPrimitive.DialogTitleProps) => (
	<DialogPrimitive.Title
		{...props}
		className={cn("text-lg font-semibold text-foreground", props.className)}
	/>
);

const ModalDescription = (props: DialogPrimitive.DialogDescriptionProps) => (
	<DialogPrimitive.Description
		{...props}
		className={cn("text-sm text-muted-foreground", props.className)}
	/>
);

export {
	Modal,
	ModalPortal,
	ModalOverlay,
	ModalTrigger,
	ModalClose,
	ModalContent,
	ModalHeader,
	ModalFooter,
	ModalTitle,
	ModalDescription,
};
