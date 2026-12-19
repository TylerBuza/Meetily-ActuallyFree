"use client"

import * as React from "react"
import * as ProgressPrimitive from "@radix-ui/react-progress"

import { cn } from "@/lib/utils"

const Progress = React.forwardRef<
  React.ElementRef<typeof ProgressPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root> & { indicatorClassName?: string }
>(({ className, value, max = 100, indicatorClassName, ...props }, ref) => {
  const limit = Number.isFinite(max) && max > 0 ? max : 100
  const current = value != null && Number.isFinite(value) ? Math.min(limit, Math.max(0, value)) : null
  return (
    <ProgressPrimitive.Root
      ref={ref}
      value={current}
      max={limit}
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-af-text/[0.12]", className)}
      {...props}
    >
      <ProgressPrimitive.Indicator
        className={cn("h-full w-full rounded-full bg-af-accent transition-transform duration-150 ease-out", indicatorClassName)}
        style={{ transform: `translateX(${((current ?? 0) / limit - 1) * 100}%)` }}
      />
    </ProgressPrimitive.Root>
  )
})
Progress.displayName = ProgressPrimitive.Root.displayName

export { Progress }
