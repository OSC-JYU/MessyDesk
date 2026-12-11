// Unlike the desk card summary, this snapshot keeps the dispatched values and complete prompts.
const SENSITIVE = /password|passwd|credential|secret|(?:api|access|private)[_-]?key|^(?:authorization|auth(?:[_-]?header)?|headers|(?:(?:access|refresh|bearer|auth|session)[_-]?)?token)$/i;

export function recordOf(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : undefined;
}

function withoutCredentials(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutCredentials);
    const record = recordOf(value);
    if (record) {
        return Object.fromEntries(Object.entries(record)
            .filter(([name]) => !SENSITIVE.test(name))
            .map(([name, item]) => [name, withoutCredentials(item)]));
    }
    if (typeof value === 'string') {
        // Source URLs can carry login details or signed query strings.
        return value.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/\s]+@/i, '$1')
            .replace(/([?&])([^=&\s]+)=([^&#\s]*)/g, (match, separator, name) =>
                SENSITIVE.test(name) || /^(?:x-amz-|x-goog-|sig(?:nature)?$)/i.test(name)
                    ? `${separator}${name}=[redacted]` : match);
    }
    return value;
}

export interface RunSettings {
    model?: string;
    modelName?: string;
    modelVersion?: string;
    params: Record<string, unknown>;
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

export function runSettings(task: unknown, fromRequest = false): RunSettings {
    const data = recordOf(task);
    const model = recordOf(data?.model);
    const params = { ...recordOf(data?.params), ...(fromRequest ? recordOf(data?.system_params) : undefined) };
    return {
        model: text(model?.id) ?? text(data?.model),
        modelName: text(model?.name) ?? text(model?.label) ?? text(data?.modelName),
        modelVersion: text(model?.version) ?? text(data?.modelVersion),
        params: recordOf(withoutCredentials(params)) ?? {},
    };
}
