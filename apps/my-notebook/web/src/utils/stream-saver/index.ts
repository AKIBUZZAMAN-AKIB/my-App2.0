/*
This file is part of the Notesnook project (https://notesnook.com/)

Copyright (C) 2023 Streetwriters (Private) Limited

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

// my-App2.0: downloads never go through a service worker (StreamSaver's mitm
// cannot run inside the Capacitor webview). Exports and backups are streamed
// straight into a file on the device through NativeKit.filesystem.
import { createNativeWriteStream } from "../../native/files";

export async function createWriteStream(
  filename: string,
  opts: {
    size?: number;
    pathname?: string;
    signal?: AbortSignal;
  } = {}
): Promise<WritableStream<Uint8Array>> {
  return createNativeWriteStream(filename, opts);
}
