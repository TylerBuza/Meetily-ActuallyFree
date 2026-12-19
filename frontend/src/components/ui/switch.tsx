"use client"

import * as React from "react"
import * as SwitchPrimitives from "@radix-ui/react-switch"

import { cn } from "@/lib/utils"

const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      "peer inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5",
      "transition-colors duration-150 ease-af",
      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent focus-visible:ring-offset-2 focus-visible:ring-offset-af-panel",
      "disabled:cursor-not-allowed disabled:opacity-45 aria-disabled:cursor-wait",
      "data-[state=checked]:bg-af-accent data-[state=unchecked]:bg-af-text-4/80 hover:data-[state=unchecked]:bg-af-text-4",
      className
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        "pointer-events-none block h-4 w-4 rounded-full bg-af-panel shadow-sm data-[state=checked]:bg-af-on-accent",
        "transition-transform duration-150 ease-af data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-0"
      )}
    />
  </SwitchPrimitives.Root>
))
Switch.displayName = SwitchPrimitives.Root.displayName

export { Switch }
