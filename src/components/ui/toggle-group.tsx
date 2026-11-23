import * as React from 'react';
import { ToggleGroup as ToggleGroupPrimitive } from 'radix-ui';

/**
 * Single-choice segmented control. Unlike the raw Radix group it never lets
 * the user clear the selection, which suits unit and mode switches.
 */
function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  className,
  ...props
}: Omit<React.ComponentProps<typeof ToggleGroupPrimitive.Root>, 'type' | 'value' | 'defaultValue' | 'onValueChange'> & {
  value: T;
  onValueChange: (value: T) => void;
  options: readonly { value: T; label: React.ReactNode; ariaLabel?: string }[];
}) {
  return (
    <ToggleGroupPrimitive.Root
      data-slot="toggle-group"
      type="single"
      value={value}
      onValueChange={next => { if (next) onValueChange(next as T); }}
      className={className}
      {...props}
    >
      {options.map(option => (
        <ToggleGroupPrimitive.Item key={option.value} data-slot="toggle-group-item" value={option.value} aria-label={option.ariaLabel}>
          {option.label}
        </ToggleGroupPrimitive.Item>
      ))}
    </ToggleGroupPrimitive.Root>
  );
}

export { SegmentedControl };
