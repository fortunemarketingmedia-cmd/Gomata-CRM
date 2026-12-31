import type { ComponentType } from 'react';
import { ArrowUpRight } from '../icons';

type BentoMetricProps = {
  label: string;
  value: string | number | undefined;
  note: string;
  icon: ComponentType;
  tone?: 'lavender' | 'green' | 'dark' | 'neutral' | 'attention';
  onClick: () => void;
};

export function BentoMetric({label,value,note,icon:Icon,tone='neutral',onClick}:BentoMetricProps){
  return <button className={`card dashboard-kpi bento-${tone}`} onClick={onClick}>
    <span><Icon/></span>
    <div><small>{label}</small><strong>{value??'—'}</strong><p>{note}</p></div>
    <ArrowUpRight/>
  </button>;
}
