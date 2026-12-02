import { Ajv } from 'ajv';

export type LaunchPolicy =
  | { mode: 'authorized-author'; minimumPermission: 'read' | 'triage' | 'write' | 'maintain' | 'admin' }
  | { mode: 'maintainer-approval'; minimumPermission: 'read' | 'triage' | 'write' | 'maintain' | 'admin'; label: string }
  | { mode: 'any-author'; allowPublicContributors: true };

export const isLaunchPolicy = new Ajv({ strict: true }).compile<LaunchPolicy>({
  "oneOf": [
    {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "mode",
        "minimumPermission"
      ],
      "properties": {
        "mode": {
          "const": "authorized-author"
        },
        "minimumPermission": {
          "$ref": "#/definitions/permission"
        }
      }
    },
    {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "mode",
        "minimumPermission",
        "label"
      ],
      "properties": {
        "mode": {
          "const": "maintainer-approval"
        },
        "minimumPermission": {
          "$ref": "#/definitions/permission"
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 50,
          "pattern": "^[a-zA-Z0-9][a-zA-Z0-9: _-]*$"
        }
      }
    },
    {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "mode",
        "allowPublicContributors"
      ],
      "properties": {
        "mode": {
          "const": "any-author"
        },
        "allowPublicContributors": {
          "const": true
        }
      }
    }
  ],
  "definitions": {
    "permission": {
      "enum": [
        "read",
        "triage",
        "write",
        "maintain",
        "admin"
      ]
    }
  }
});
