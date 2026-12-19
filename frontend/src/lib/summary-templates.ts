import { invoke } from '@tauri-apps/api/core';

export interface TemplateInfo {
  id: string;
  name: string;
  description: string;
  isCustom: boolean;
  isDefault: boolean;
}

export interface TemplateSection {
  title: string;
  instruction: string;
  format: 'paragraph' | 'list' | 'table' | 'string';
  item_format?: string;
  example_item_format?: string;
}

export interface TemplateDefinition {
  name: string;
  description: string;
  sections: TemplateSection[];
}

export const listTemplates = () => invoke<TemplateInfo[]>('api_list_templates');

export async function getTemplateDefinition(templateId: string) {
  const details = await invoke<{ id: string; definition: TemplateDefinition }>('api_get_template_details', { templateId });
  if (details.id !== templateId || !details.definition?.sections?.length) throw new Error('Missing template details');
  return details.definition;
}

// Settings can unmount before the native write finishes. Refresh whichever
// pickers are mounted when it commits, and let a new run wait for that write.
type Mutation = 'api_delete_custom_template' | 'api_set_default_template' | 'api_save_custom_template';
type Listener = (command: Mutation, templateId: string) => void;
const listeners = new Set<Listener>();
let writing: Promise<unknown> | null = null;

export function onTemplatesChanged(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function waitForTemplateChange() {
  // A rejected write leaves the previous native preference in force.
  if (writing) await writing.catch(() => undefined);
}

async function change(command: Mutation, args: { templateId: string; templateJson?: string; editing?: boolean }) {
  if (writing) throw new Error('A template change is already in progress.');
  writing = invoke(command, args);
  try {
    await writing;
    for (const listener of listeners) listener(command, args.templateId);
  } finally {
    writing = null;
  }
}

export const setDefaultTemplate = (templateId: string) => change('api_set_default_template', { templateId });
export const deleteCustomTemplate = (templateId: string) => change('api_delete_custom_template', { templateId });

export function saveCustomTemplate(editId: string | null, template: TemplateDefinition) {
  // IDs also appear in the summary cache. Keep names out of new IDs and retain
  // the original ID on rename. getRandomValues works on custom WebView schemes.
  const templateId = editId ?? `custom_${crypto.getRandomValues(new Uint32Array(4)).join('-')}`;
  return change('api_save_custom_template', {
    templateId,
    templateJson: JSON.stringify(template, null, 2),
    editing: editId !== null,
  });
}
