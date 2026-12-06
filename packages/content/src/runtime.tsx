import { createContext, createElement, use, type ComponentType, type FC, type ReactNode } from 'react';
import type { ContentNode, PartChildren, PartComponents } from './parts.ts';

// Renders a document's parts with the app's components. The app sets its components once, around every page that
// shows documents, and each page places the document's pieces (summary, main, side) where it wants them:
//
//   <ContentComponents components={docParts}>
//     …
//     <Content nodes={document.main} />
//   </ContentComponents>

const ComponentsContext = createContext<PartComponents | null>(null);

export interface ContentComponentsProps {
  readonly components: PartComponents;
  readonly children: ReactNode;
}

export const ContentComponents: FC<ContentComponentsProps> = ({ components, children }) => {
  return <ComponentsContext value={components}>{children}</ComponentsContext>;
};

function renderNodes(nodes: readonly ContentNode[], components: PartComponents): ReactNode[] {
  return nodes.map((node, index) => {
    if ('text' in node) return node.text;
    // SAFETY: `components` has a component for every part name, taking that part's props (PartComponents), and
    // `node.props` are the props of `node.part`; TypeScript can't relate the two through the union.
    const Component = components[node.part] as ComponentType<object & PartChildren>;
    const children = node.children.length > 0 ? renderNodes(node.children, components) : undefined;
    return createElement(Component, { ...node.props, key: index }, children);
  });
}

export interface ContentProps {
  readonly nodes: readonly ContentNode[];
}

/** A run of parts, rendered with the components ContentComponents set. */
export const Content: FC<ContentProps> = ({ nodes }) => {
  const components = use(ComponentsContext);
  if (!components) throw new Error('Content renders inside ContentComponents, which gives it the components to use');
  return renderNodes(nodes, components);
};
