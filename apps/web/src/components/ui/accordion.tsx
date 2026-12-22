import * as React from "react"
import {
  AccordionHeader as AccordionHeaderPrimitive,
  AccordionItem as AccordionItemPrimitive,
  AccordionPanel as AccordionPanelPrimitive,
  Accordion as AccordionPrimitive,
  AccordionTrigger as AccordionTriggerPrimitive,
} from "@ui-sdk/react/accordion"
import { cn } from "cn"
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react"

function Accordion({
  className,
  collapsible = true,
  hiddenUntilFound = true,
  ...props
}: React.ComponentProps<typeof AccordionPrimitive>) {
  return (
    <AccordionPrimitive
      collapsible={collapsible}
      hiddenUntilFound={hiddenUntilFound}
      className={cn("flex w-full flex-col", className)}
      {...props}
    />
  )
}

function AccordionItem({
  className,
  ...props
}: React.ComponentProps<typeof AccordionItemPrimitive>) {
  return (
    <AccordionItemPrimitive
      className={cn("rounded-lg bg-muted px-5 in-data-[slot=block]:bg-background", className)}
      {...props}
    />
  )
}

function AccordionTrigger({
  className,
  children,
  heading: Heading = "h3",
  ...props
}: Omit<React.ComponentProps<typeof AccordionTriggerPrimitive>, "children"> & {
  children?: React.ReactNode
  heading?: "h2" | "h3"
}) {
  return (
    <AccordionHeaderPrimitive className="flex" render={<Heading />}>
      <AccordionTriggerPrimitive
        className={cn(
          "group/accordion-trigger relative flex flex-1 items-center justify-between gap-4 rounded-md border border-transparent py-4.5 text-left text-sm font-medium transition-all outline-none  focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:after:border-ring aria-disabled:pointer-events-none aria-disabled:opacity-50 **:data-[slot=accordion-trigger-icon]:ml-auto **:data-[slot=accordion-trigger-icon]:size-4 **:data-[slot=accordion-trigger-icon]:text-muted-foreground",
          className
        )}
        {...props}
      >
        {children}
        <ChevronDownIcon data-slot="accordion-trigger-icon" className="pointer-events-none shrink-0 group-aria-expanded/accordion-trigger:hidden" />
        <ChevronUpIcon data-slot="accordion-trigger-icon" className="pointer-events-none hidden shrink-0 group-aria-expanded/accordion-trigger:inline" />
      </AccordionTriggerPrimitive>
    </AccordionHeaderPrimitive>
  )
}

function AccordionContent({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof AccordionPanelPrimitive>, "children"> & {
  children?: React.ReactNode
}) {
  return (
    <AccordionPanelPrimitive
      className="overflow-hidden text-sm data-open:animate-accordion-down data-ending-style:animate-accordion-up"
      {...props}
    >
      <div
        className={cn(
          "h-(--accordion-panel-height) pt-0 pb-4 data-ending-style:h-0 data-starting-style:h-0 [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground [&_p:not(:last-child)]:mb-4",
          className
        )}
      >
        {children}
      </div>
    </AccordionPanelPrimitive>
  )
}

export { Accordion, AccordionItem, AccordionTrigger, AccordionContent }
