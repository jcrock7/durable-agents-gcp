import { Fragment, type ReactNode } from "react";

/** The page header: title, a one-line subtitle and the record reference, over a heavy ink rule. */
export function SheetHead({ title, prepared, refLine, refSub, children }: { title: ReactNode; prepared?: ReactNode; refLine?: ReactNode; refSub?: ReactNode; children?: ReactNode }) {
  return (
    <header className="sheet-head">
      <div className="sheet-title">
        {children}
        <h1>{title}</h1>
        {prepared && <p>{prepared}</p>}
      </div>
      {(refLine || refSub) && (
        <div className="sheet-ref">
          {refLine && <b>{refLine}</b>}
          {refSub && <span>{refSub}</span>}
        </div>
      )}
    </header>
  );
}

/** Renders an agent's page recipe: the blocks it names, in its order, in the main and margin columns. */
export function SheetColumns({ layout, blocks }: { layout: { main: string[]; margin: string[] }; blocks: Record<string, ReactNode> }) {
  return (
    <div className="sheet-cols">
      <div className="sheet-main">{layout.main.map((id) => blocks[id] && <Fragment key={id}>{blocks[id]}</Fragment>)}</div>
      <div className="sheet-margin">{layout.margin.map((id) => blocks[id] && <Fragment key={id}>{blocks[id]}</Fragment>)}</div>
    </div>
  );
}
