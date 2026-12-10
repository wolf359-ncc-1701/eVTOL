import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { data } from './store.mjs';

export const openVspPlugin = Object.freeze({ id: 'room.openvsp', label: 'OpenVSP' });
const run = promisify(execFile);
const componentTypes = ['POD', 'FUSELAGE', 'WING'];
const parameterNames = {
  x: 'X_Rel_Location',
  y: 'Y_Rel_Location',
  z: 'Z_Rel_Location',
  roll: 'X_Rel_Rotation',
  pitch: 'Y_Rel_Rotation',
  yaw: 'Z_Rel_Rotation',
  scale: 'Scale',
};
const maximumOutput = 2 * 1024 * 1024;

export function openVspExecutable() {
  let configured = process.env.COLLAB_OPENVSP_EXE;
  if (!configured) {
    try {
      configured = fs.readFileSync(path.join(data, 'openvsp-path.txt'), 'utf8').trim();
    } catch {
      return null;
    }
  }
  if (
    !path.isAbsolute(configured) ||
    !/^vspscript(?:\.exe)?$/i.test(path.basename(configured))
  )
    return null;
  try {
    const executable = fs.realpathSync(configured);
    if (fs.statSync(executable).isFile()) return executable;
  } catch {
    return null;
  }
  return null;
}

export const openVspTool = {
  name: 'openvsp_create',
  description:
    'Create a new downloadable OpenVSP .vsp3 using built-in parametric components. Each component uses default OpenVSP shape with optional position, rotation in degrees, uniform scale and POD design length.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['filename', 'components'],
    properties: {
      filename: { type: 'string', description: 'Download basename ending in .vsp3.' },
      components: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'type'],
          properties: {
            name: {
              type: 'string',
              description:
                'Unique ASCII letter/digit name, with spaces, dashes or underscores.',
            },
            type: { type: 'string', enum: componentTypes },
            ...Object.fromEntries(
              Object.keys(parameterNames).map((key) => [key, { type: 'number' }]),
            ),
            length: {
              type: 'number',
              description: 'Design length for a POD component only.',
            },
          },
        },
      },
    },
  },
};

export function normalizeOpenVspRequest(input) {
  if (
    !input ||
    Object.keys(input).some((key) => !['filename', 'components'].includes(key))
  )
    throw Error('OpenVSP 参数无效。');
  const { filename, components } = input;
  if (
    typeof filename !== 'string' ||
    !/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,83}\.vsp3$/iu.test(filename) ||
    /[ .]\.vsp3$/i.test(filename) ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:[ .]|$)/i.test(filename)
  )
    throw Error('请指定有效的 .vsp3 文件名。');
  if (!Array.isArray(components) || components.length < 1 || components.length > 8)
    throw Error('OpenVSP 每次支持 1 至 8 个组件。');
  const names = new Set();
  const normalized = components.map((component) => {
    const { name, type } = component || {};
    if (
      typeof name !== 'string' ||
      !/^[A-Za-z0-9][ A-Za-z0-9_-]{0,47}$/.test(name) ||
      names.has(name.toLowerCase()) ||
      !componentTypes.includes(type)
    )
      throw Error('请使用唯一的 ASCII 组件名称和受支持的组件类型。');
    names.add(name.toLowerCase());
    const result = { name, type };
    const allowed = Object.keys(parameterNames);
    if (type === 'POD') allowed.push('length');
    for (const key of Object.keys(component)) {
      if (!['name', 'type', ...allowed].includes(key))
        throw Error('OpenVSP 组件包含未注册参数。');
    }
    for (const key of allowed) {
      if (!Object.hasOwn(component, key)) continue;
      const value = component[key];
      const positive = key === 'scale' || key === 'length';
      const maximum = key === 'scale' ? 100 : 10000;
      if (
        !Number.isFinite(value) ||
        Math.abs(value) > maximum ||
        (positive && value < 0.01)
      ) {
        throw Error('OpenVSP 参数数值超出范围。');
      }
      result[key] = value;
    }
    return result;
  });
  return { filename, components: normalized };
}

export async function buildOpenVspModel(executable, components, signal) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'collab-openvsp-'));
  try {
    const geometry = components.flatMap((part, index) => {
      const id = 'geom' + index;
      const lines = [
        '    string ' + id + ' = AddGeom("' + part.type + '", "");',
        '    SetGeomName(' + id + ', "' + part.name + '");',
      ];
      for (const [key, name] of Object.entries(parameterNames)) {
        if (part[key] !== undefined)
          lines.push(
            '    SetParmVal(' + id + ', "' + name + '", "XForm", ' + part[key] + ');',
          );
      }
      if (part.length !== undefined)
        lines.push(
          '    SetParmVal(' + id + ', "Length", "Design", ' + part.length + ');',
        );
      return lines;
    });
    const script = [
      'void main() {',
      '    VSPRenew();',
      ...geometry,
      '    Update();',
      '    WriteVSPFile("model.vsp3", SET_ALL);',
      '    VSPRenew();',
      '    ReadVSPFile("model.vsp3");',
      '    array<string> ids = FindGeoms();',
      '    if (ids.size() == ' + components.length + ') Print("COLLAB_VSP_OK");',
      '}',
    ].join('\n');
    await writeFile(path.join(directory, 'create.vspscript'), script, {
      encoding: 'ascii',
      flag: 'wx',
    });
    const { stdout, stderr } = await run(executable, ['-script', 'create.vspscript'], {
      cwd: directory,
      windowsHide: true,
      timeout: 25000,
      maxBuffer: 65536,
      signal,
    });
    if (!stdout.includes('COLLAB_VSP_OK') || stderr.trim())
      throw Error('OpenVSP 未能重新打开生成的文件。');
    const file = path.join(directory, 'model.vsp3');
    const output = await stat(file);
    if (!output.isFile() || output.size < 100 || output.size > maximumOutput)
      throw Error('OpenVSP 文件大小无效。');
    return await readFile(file);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}
