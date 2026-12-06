/**
 * Item 12: Contact Picker (navigator.contacts.select(), getProperties(), ContactsManager).
 *
 * ACTION_PICK on ContactsContract.Contacts in the host process; only the picked contact is
 * read, through the URI grant the picker returns (no READ_CONTACTS). Android's picker returns
 * one contact, so `multiple: true` resolves with at most one.
 */
import { requireSession, webApiError, webPlatformPlugin, type WebApiFeature } from './types';

export const CONTACT_PROPERTIES = ['name', 'email', 'tel', 'address'] as const;
const MAX_VALUES = 20;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, MAX_VALUES).map((item) => item.slice(0, 1024)) : [];
}

/** Keeps only the requested properties, in the ContactInfo shape. */
export function normalizeContact(raw: any, properties: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (properties.includes('name')) out.name = strings(raw?.name);
  if (properties.includes('email')) out.email = strings(raw?.email);
  if (properties.includes('tel')) out.tel = strings(raw?.tel);
  if (properties.includes('address')) {
    out.address = (Array.isArray(raw?.address) ? raw.address : []).slice(0, MAX_VALUES).map((address: any) => ({
      addressLine: strings(address?.addressLine),
      city: String(address?.city ?? '').slice(0, 256),
      country: String(address?.country ?? '').slice(0, 256),
      dependentLocality: '',
      organization: '',
      phone: '',
      postalCode: String(address?.postalCode ?? '').slice(0, 64),
      recipient: '',
      region: String(address?.region ?? '').slice(0, 256),
      sortingCode: '',
    }));
  }
  return out;
}

export const contactPickerFeature: WebApiFeature = {
  id: 'contactPicker',
  shims: ['navigator.contacts', 'ContactsManager', 'ContactAddress'],
  longMethods: ['contacts.select'],
  methods: () => ({
    'contacts.select': {
      capability: 'contactPicker',
      run: async (context, [options]) => {
        requireSession(context);
        const properties: string[] = Array.from(new Set<string>((Array.isArray(options?.properties) ? options.properties : []).map((value: unknown) => String(value))));
        if (!properties.length || properties.some((property) => !(CONTACT_PROPERTIES as readonly string[]).includes(property))) throw webApiError('TYPE', 'Invalid contact properties');
        const result: any = await webPlatformPlugin().contactsSelect({ properties });
        const contacts = Array.isArray(result?.contacts) ? result.contacts.slice(0, 1) : [];
        return { contacts: contacts.map((contact: any) => normalizeContact(contact, properties)) };
      },
    },
  }),
  shim: String.raw`
    if (!navigator.contacts || typeof navigator.contacts.select !== 'function') {
      const PROPS = ['name', 'email', 'tel', 'address'];
      const KEY = {};
      let open = false;
      class ContactAddress {
        constructor(key, init) {
          if (key !== KEY) throw new TypeError('Illegal constructor');
          for (const field of ['addressLine', 'city', 'country', 'dependentLocality', 'organization', 'phone', 'postalCode', 'recipient', 'region', 'sortingCode']) define(this, field, field === 'addressLine' ? Object.freeze(init[field] || []) : (init[field] || ''));
        }
        toJSON() { const out = {}; for (const key of Object.keys(this)) out[key] = this[key]; return out; }
      }
      class ContactsManager {
        constructor(key) { if (key !== KEY) throw new TypeError('Illegal constructor'); }
        getProperties() { return Promise.resolve(PROPS.slice()); }
        select(properties, options = {}) {
          return Promise.resolve().then(async () => {
            if (!isTop()) throw dom('InvalidStateError', 'The contact picker is only available to the top-level document');
            if (properties == null || typeof properties[Symbol.iterator] !== 'function') throw new TypeError("Failed to execute 'select' on 'ContactsManager': The provided value cannot be converted to a sequence.");
            const list = Array.from(properties, String);
            if (!list.length) throw new TypeError("Failed to execute 'select' on 'ContactsManager': At least one property must be provided");
            for (const property of list) if (!PROPS.includes(property)) throw new TypeError("Failed to execute 'select' on 'ContactsManager': The provided value '" + property + "' is not a valid enum value of type ContactProperty.");
            if (open) throw dom('InvalidStateError', 'The contact picker is already showing');
            requireActivation('navigator.contacts.select()');
            open = true;
            try {
              const result = await callDom('contacts.select', [{ properties: Array.from(new Set(list)), multiple: !!(options && options.multiple) }], 'InvalidStateError');
              const contacts = result && Array.isArray(result.contacts) ? result.contacts : [];
              return contacts.map((contact) => {
                if (contact.address) contact.address = contact.address.map((address) => new ContactAddress(KEY, address));
                return contact;
              });
            } finally { open = false; }
          });
        }
      }
      const manager = new ContactsManager(KEY);
      define(window, 'ContactsManager', ContactsManager);
      define(window, 'ContactAddress', ContactAddress);
      getter(Navigator.prototype, 'contacts', () => manager);
    }`,
};
