import { useCallback, useEffect, useRef, useState } from 'react';
import { Controller, useFormContext, useFormState, useWatch } from 'react-hook-form';
import { Button } from '@/components/ui/button';
import { Save } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import Editor from '@monaco-editor/react';
import type { editor } from 'monaco-editor';
import { saveComposeFile } from '@/data/stacks/functions';
import { composeContentSchema } from '@/data/stacks/schemas';
import { useToast } from '@/hooks/toastAtom';
import { COMPOSE_SAVE_FAILED_MESSAGE, serverFailureCopy } from '@/lib/errors/server-fn-error-copy';
import { Spinner } from '@/components/ui/spinner';
import type { StackFormValues } from '@/components/stacks/stack-form';

interface ComposeEditorProps {
  stackName: string;
  _monacoLoader?: () => Promise<unknown>;
  _saveCompose?: typeof saveComposeFile;
}

/**
 * Compose YAML editor. The draft lives in the shared stack form under the
 * `compose` field (not local state) so switching tabs and back keeps edits.
 * Saving commits via git, then rebaselines the field so it reads clean again.
 */
export default function ComposeEditor({ stackName, _monacoLoader, _saveCompose }: Readonly<ComposeEditorProps>) {
  const [monacoReady, setMonacoReady] = useState(false);
  const [monacoLoadFailed, setMonacoLoadFailed] = useState(false);
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const queryClient = useQueryClient();

  const { control, getValues, resetField } = useFormContext<StackFormValues>();
  const { dirtyFields } = useFormState({ control, name: 'compose' });
  const isDirty = !!dirtyFields.compose;
  const contentCheck = composeContentSchema.safeParse(useWatch({ control, name: 'compose' }));
  const contentError = contentCheck.success ? null : contentCheck.error.issues[0].message;
  const { showToast } = useToast();

  // Monaco setup (local workers + YAML support) is in a separate file that uses
  // Vite's ?worker imports. Must complete before Editor mounts to avoid
  // "Could not create web worker(s)" warning.
  useEffect(() => {
    let isMounted = true;
    const loader = _monacoLoader ?? (() => import('@/lib/monaco-setup'));
    setMonacoReady(false);
    setMonacoLoadFailed(false);
    loader()
      .then(() => { if (isMounted) setMonacoReady(true); })
      .catch((err: unknown) => { console.error('Monaco bootstrap failed:', err); if (isMounted) setMonacoLoadFailed(true); });
    return () => { isMounted = false; };
  }, [_monacoLoader]);

  const saveMutation = useMutation({
    mutationFn: (content: string) => (_saveCompose ?? saveComposeFile)({ data: { stackName, content } }),
    onSuccess: async (_data, content) => {
      // Rebaseline to the saved text so the field reads clean without waiting for
      // the refetch (which lands the same value and would otherwise flash dirty).
      // Skip if the user kept typing while the request was in flight (the field
      // no longer matches what we committed) so those newer edits stay dirty.
      if (getValues('compose') === content) {
        resetField('compose', { defaultValue: content });
      }
      await queryClient.invalidateQueries({ queryKey: ['stack-detail', stackName] });
    },
    onError: (err) => {
      const { message } = serverFailureCopy(err, {
        labels: { content: 'Compose file', stackName: 'Stack name' },
        fallback: COMPOSE_SAVE_FAILED_MESSAGE,
      });
      showToast(message, 'error');
    },
  });

  const handleEditorMount = useCallback((editorInstance: editor.IStandaloneCodeEditor) => {
    editorRef.current = editorInstance;
    // An opening keyboard makes the editor lower, and Monaco does not keep the cursor in view then.
    editorInstance.onDidLayoutChange(() => {
      const position = editorInstance.getPosition();
      if (position && editorInstance.hasTextFocus()) editorInstance.revealPositionInCenterIfOutsideViewport(position);
    });
  }, []);

  // Reads the current theme on each render. Theme toggles trigger re-renders
  // via the settings atom, so this stays in sync without a MutationObserver.
  const isDark = typeof document !== 'undefined'
    && document.documentElement.dataset.colorScheme === 'dark';

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-sm bg-chart-bg">
      {/* Toolbar */}
      <div className="flex items-center gap-3 px-3 py-2 border-b border-border mobile:py-1 max-sm:flex-wrap max-sm:gap-x-1">
        <p className="text-sm font-medium flex-1 whitespace-nowrap">
          docker-compose.yml
          {isDirty && <span aria-hidden className="ml-1.5 inline-block size-1.5 rounded-full bg-primary align-middle sm:hidden" />}
        </p>
        {isDirty && contentError && (
          <span role="alert" className="text-xs text-destructive max-sm:order-last max-sm:basis-full">
            {contentError}
          </span>
        )}
        {isDirty && !contentError && (
          <span className="text-xs opacity-60 max-sm:sr-only">
            Unsaved changes
          </span>
        )}
        <Button
          requires="write"
          size="sm"
          onClick={() => saveMutation.mutate(getValues('compose'))}
          disabled={!isDirty || contentError !== null || saveMutation.isPending}
          className="ml-auto normal-case"
        >
          {saveMutation.isPending ? <Spinner className="size-3.5" /> : <Save size={14} />}
          Save &amp; Commit
        </Button>
      </div>

      {/* Editor */}
      <div className="min-h-0 flex-1">
        {monacoLoadFailed ? (
          <div className="flex items-center justify-center h-full">
            <p className="text-sm opacity-50">
              Failed to load editor. Please refresh the page.
            </p>
          </div>
        ) : monacoReady ? (
          <Controller
            control={control}
            name="compose"
            render={({ field }) => (
              <Editor
                height="100%"
                language="yaml"
                theme={isDark ? 'vs-dark' : 'light'}
                value={field.value}
                onChange={(newContent = '') => field.onChange(newContent)}
                onMount={handleEditorMount}
                options={{
                  minimap: { enabled: false },
                  fontSize: 13,
                  lineNumbers: 'on',
                  scrollBeyondLastLine: false,
                  wordWrap: 'on',
                  tabSize: 2,
                  automaticLayout: true,
                  padding: { top: 8, bottom: 8 },
                  renderLineHighlight: 'line',
                  fixedOverflowWidgets: true,
                }}
                loading={
                  <div className="flex items-center justify-center h-full">
                    <Spinner className="size-6" />
                  </div>
                }
              />
            )}
          />
        ) : (
          <div className="flex items-center justify-center h-full">
            <Spinner className="size-6" />
          </div>
        )}
      </div>
    </div>
  );
}
