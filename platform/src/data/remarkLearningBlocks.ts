import { visit } from 'unist-util-visit';

interface DirectiveNode {
  type: string;
  name?: string;
  attributes?: Record<string, string | null | undefined>;
  children?: unknown[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string>;
  };
  value?: string;
}

const KNOWN_CONTAINERS = new Set([
  'exercise',
  'hint',
  'solution',
  'complete-implementation',
  'visualization',
]);

/**
 * Remark plugin that maps explicit learning container directives
 * (exercise, hint, solution, complete-implementation) to custom HAST elements
 * rendered by dedicated React components, while restoring any unintended
 * single-colon textDirectives (such as URL params like :workspaceId) back to
 * literal Markdown text.
 */
export function remarkLearningBlocks() {
  return (tree: unknown) => {
    visit(tree as DirectiveNode, (node: DirectiveNode) => {
      if (node.type === 'textDirective' && node.name) {
        // Restore literal ":param" text so route parameters like /:workspaceId are never eaten
        const label =
          Array.isArray(node.children) && node.children.length > 0
            ? `[${(node.children as DirectiveNode[]).map((c) => c.value ?? '').join('')}]`
            : '';
        node.type = 'text';
        node.value = `:${node.name}${label}`;
        delete node.name;
        delete node.attributes;
        delete node.children;
        return;
      }

      if (node.type === 'leafDirective' && node.name) {
        node.type = 'text';
        node.value = `::${node.name}`;
        delete node.name;
        delete node.attributes;
        delete node.children;
        return;
      }

      if (node.type !== 'containerDirective' || !node.name) return;
      if (!KNOWN_CONTAINERS.has(node.name)) return;

      const attrs = node.attributes ?? {};
      node.data = node.data ?? {};

      if (node.name === 'exercise') {
        node.data.hName = 'learning-exercise';
        node.data.hProperties = {
          'data-exercise-id': attrs.id ?? '',
          'data-exercise-type': attrs.type ?? 'your-turn',
          'data-exercise-title': attrs.title ?? 'Practice Exercise',
        };
      } else if (node.name === 'hint') {
        node.data.hName = 'learning-hint';
        node.data.hProperties = {
          'data-hint-title': attrs.title ?? '',
        };
      } else if (node.name === 'solution') {
        node.data.hName = 'learning-solution';
        node.data.hProperties = {
          'data-solution-title': attrs.title ?? 'Reference Solution',
        };
      } else if (node.name === 'complete-implementation') {
        node.data.hName = 'learning-complete-impl';
        node.data.hProperties = {
          'data-impl-id': attrs.id ?? '',
          'data-impl-file': attrs.file ?? '',
          'data-impl-title': attrs.title ?? 'Complete Implementation',
        };
      } else if (node.name === 'visualization') {
        node.data.hName = 'learning-visualization';
        node.data.hProperties = {
          'data-visualization-id': attrs.id ?? '',
          'data-visualization-kind': attrs.kind ?? '',
          'data-visualization-title': attrs.title ?? 'Interactive system trace',
        };
      }
    });
  };
}
