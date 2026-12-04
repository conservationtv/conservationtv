import type { ComponentProps, FC, FormEvent, ReactNode } from 'react';
import { MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useSearchParams } from 'react-router';
import { Button } from '@conservationtv/ui/components/button';
import { Input } from '@conservationtv/ui/components/input';
import { Label } from '@conservationtv/ui/components/label';
import { NativeSelect } from '@conservationtv/ui/components/native-select';
import { cn } from '@conservationtv/ui/lib/utils';

import { useFilter } from '@/hooks/use-filter';

// A page's filters, kept in its query string so a filtered view can be linked to and survives a reload. The form
// writes every named field it holds into the query string as it is submitted, leaving out the blank ones:
//
//   <Filters>
//     <FilterInput name="namespace" label="Namespace" placeholder="staging" />
//     <FilterSelect name="status" label="Status" defaultValue="active">
//       <NativeSelectOption value="active">Active</NativeSelectOption>
//     </FilterSelect>
//   </Filters>
//
// Pages read the same names back with useFilter (hooks/use-filter.ts).

export interface FiltersProps {
  /** The fields, each named for its query parameter. */
  children: ReactNode;
  className?: string;
}

/**
 * The filters' form. Its fields are uncontrolled, filled from the query string: it is remade whenever the query string
 * changes (back and forward included), so they always show what is applied.
 */
export const Filters: FC<FiltersProps> = ({ children, className }) => {
  const [search, setSearch] = useSearchParams();
  const apply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const next = new URLSearchParams();
    for (const [name, value] of data) {
      const text = String(value).trim();
      if (text !== '') next.set(name, text);
    }
    setSearch(next);
  };
  return (
    <form key={search.toString()} onSubmit={apply} className={cn('flex flex-wrap items-end gap-3', className)}>
      {children}
      <Button type="submit" variant="outline">
        <MagnifyingGlassIcon />
        Apply
      </Button>
    </form>
  );
};

export interface FilterInputProps extends Omit<ComponentProps<typeof Input>, 'name' | 'defaultValue'> {
  name: string;
  label: string;
  /** What it shows while the query string doesn't say. */
  defaultValue?: string;
}

/** A free-text filter, such as a namespace or an organisation. */
export const FilterInput: FC<FilterInputProps> = ({ name, label, defaultValue = '', className, ...props }) => {
  const value = useFilter(name);
  const id = `filter-${name}`;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={name} defaultValue={value ?? defaultValue} className={cn('w-44', className)} {...props} />
    </div>
  );
};

export interface FilterSelectProps extends Omit<ComponentProps<typeof NativeSelect>, 'name' | 'defaultValue'> {
  name: string;
  label: string;
  /** What it shows while the query string doesn't say. */
  defaultValue?: string;
  /** NativeSelectOptions. */
  children: ReactNode;
}

/** A filter from a fixed set of values, such as a grant's status. */
export const FilterSelect: FC<FilterSelectProps> = ({ name, label, defaultValue = '', children, ...props }) => {
  const value = useFilter(name);
  const id = `filter-${name}`;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <NativeSelect id={id} name={name} defaultValue={value ?? defaultValue} {...props}>
        {children}
      </NativeSelect>
    </div>
  );
};
