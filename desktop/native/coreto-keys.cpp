// Vigia o teclado (e os botões do mouse) no Windows e avisa quando um atalho é apertado e solto, com qualquer programa em
// primeiro plano: um jogo em tela cheia, por exemplo. É o que o Electron (`globalShortcut`, que usa
// RegisterHotKey) não consegue: o Windows não entrega esses atalhos a quem está atrás de um jogo, e uma tecla sozinha
// (como "V") nem pode ser registrada. Aqui as teclas vêm do Raw Input com RIDEV_INPUTSINK, que entrega o teclado
// a este programa mesmo sem foco. Não instala hook nem injeta nada em outros programas, e não engole as teclas:
// o jogo continua recebendo tudo, como no Discord.
//
// Conversa com o Coreto por linhas de texto:
//   entrada:  set <ação> <combinação>   define (ou troca) o atalho de uma ação; combinação vazia remove
//             clear                     remove todos
//   saída:    ready                     pronto para vigiar
//             fire <ação>               o atalho foi apertado
//             release <ação>            o atalho que foi apertado deixou de estar (uma das teclas foi solta)
// Uma combinação são teclas separadas por "+"; cada tecla é uma lista de códigos de varredura (scan codes) em
// hexadecimal separados por "|", qualquer um serve (ex.: Ctrl = "1D|E01D"; o prefixo E0 marca as teclas estendidas).
// Os botões do mouse são F003 (meio), F004 e F005 (laterais). O mouse só é vigiado enquanto algum atalho usa um deles:
// ele manda centenas de avisos de movimento por segundo.
// O atalho dispara quando todas as teclas dele estão apertadas (podem haver outras, como as de andar num jogo) e
// uma delas acabou de ser apertada. Havendo mais de um atalho satisfeito, vale o que tem mais teclas.
// Para quando a entrada padrão fecha (o app fechou). Em caso de erro escreve "erro: ..." na saída de erro.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <vector>

#pragma comment(lib, "user32.lib")

namespace {

using KeyId = uint16_t;  // código de varredura; 0xE000 | código nas teclas estendidas

struct Bind {
  std::vector<std::vector<KeyId>> keys;  // cada tecla do atalho, com os códigos que a representam
  bool satisfied = false;
  bool fired = false;  // avisou "fire" e ainda deve o "release"
};

std::mutex g_lock;
std::map<std::string, Bind> g_binds;
std::map<KeyId, DWORD> g_down;  // teclas apertadas agora e quando chegaram (GetTickCount)
HWND g_window = nullptr;

constexpr KeyId kMouse = 0xF000;  // F003, F004, F005: botões do mouse
bool IsMouse(KeyId id) { return (id & 0xFF00) == kMouse; }
/** Pede à janela para começar (wParam 1) ou parar (0) de receber o mouse. */
constexpr UINT kWatchMouse = WM_APP + 1;
bool g_mouseAsked = false;

constexpr UINT_PTR kPruneTimer = 1;
constexpr UINT kPruneMs = 500;
/** Uma tecla recém-chegada não é conferida contra o estado do sistema (ele pode ainda não ter atualizado). */
constexpr DWORD kPruneGraceMs = 150;

void Say(const std::string& line) {
  fwrite(line.data(), 1, line.size(), stdout);
  fputc('\n', stdout);
  if (fflush(stdout) != 0) PostMessageW(g_window, WM_CLOSE, 0, 0);  // ninguém lê mais: o app fechou
}

bool ParseKey(const std::string& text, std::vector<KeyId>* out) {
  std::stringstream alternatives(text);
  std::string item;
  while (std::getline(alternatives, item, '|')) {
    if (item.empty() || item.size() > 4) return false;
    char* end = nullptr;
    unsigned long value = strtoul(item.c_str(), &end, 16);
    if (*end != '\0' || value == 0 || value > 0xFFFF) return false;
    out->push_back(static_cast<KeyId>(value));
  }
  return !out->empty();
}

bool ParseCombo(const std::string& text, Bind* out) {
  std::stringstream keys(text);
  std::string item;
  while (std::getline(keys, item, '+')) {
    std::vector<KeyId> key;
    if (!ParseKey(item, &key)) return false;
    out->keys.push_back(key);
  }
  return !out->keys.empty() && out->keys.size() <= 8;
}

bool IsDown(const std::vector<KeyId>& alternatives) {
  for (KeyId id : alternatives) {
    if (g_down.count(id)) return true;
  }
  return false;
}

/** Avisa os atalhos que deixaram de valer e os que acabaram de ficar completos; destes, só o de mais teclas. */
void Evaluate(bool keyWentDown) {
  std::vector<std::pair<size_t, std::string>> fresh;
  size_t biggest = 0;
  for (auto& [action, bind] : g_binds) {
    bool all = true;
    for (const auto& key : bind.keys) {
      if (!IsDown(key)) {
        all = false;
        break;
      }
    }
    if (all) biggest = std::max(biggest, bind.keys.size());
    if (all && !bind.satisfied && keyWentDown) fresh.emplace_back(bind.keys.size(), action);
    bind.satisfied = all;
    if (!all && bind.fired) {
      bind.fired = false;
      Say("release " + action);
    }
  }
  for (const auto& [size, action] : fresh) {
    if (size == biggest) {
      g_binds[action].fired = true;
      Say("fire " + action);
      return;
    }
  }
}

/** Uma tecla ou um botão foi apertado ou solto. */
void OnInput(KeyId id, bool up) {
  std::lock_guard<std::mutex> guard(g_lock);
  if (up) {
    g_down.erase(id);
    Evaluate(false);
    return;
  }
  // Repetição automática chega como mais um "apertou" da mesma tecla: só a primeira conta.
  bool fresh = g_down.emplace(id, GetTickCount()).second;
  Evaluate(fresh);
}

void OnKey(const RAWKEYBOARD& key) {
  if (key.MakeCode == 0 || key.MakeCode == 0xFF) return;  // teclas "falsas" do Windows (overrun)
  if (key.Flags & RI_KEY_E1) return;                      // Pause: sequência especial, sem uso em atalhos
  KeyId id = static_cast<KeyId>((key.Flags & RI_KEY_E0 ? 0xE000 : 0) | (key.MakeCode & 0xFF));
  OnInput(id, (key.Flags & RI_KEY_BREAK) != 0);
}

void OnMouse(const RAWMOUSE& mouse) {
  const USHORT flags = mouse.usButtonFlags;
  if (flags == 0) return;  // só movimento
  if (flags & RI_MOUSE_MIDDLE_BUTTON_DOWN) OnInput(kMouse | 3, false);
  if (flags & RI_MOUSE_MIDDLE_BUTTON_UP) OnInput(kMouse | 3, true);
  if (flags & RI_MOUSE_BUTTON_4_DOWN) OnInput(kMouse | 4, false);
  if (flags & RI_MOUSE_BUTTON_4_UP) OnInput(kMouse | 4, true);
  if (flags & RI_MOUSE_BUTTON_5_DOWN) OnInput(kMouse | 5, false);
  if (flags & RI_MOUSE_BUTTON_5_UP) OnInput(kMouse | 5, true);
}

/** O código virtual do Windows para uma tecla ou um botão, para perguntar se está apertado (0 = não sei). */
UINT VirtualKey(KeyId id) {
  if (IsMouse(id)) return id == (kMouse | 3) ? VK_MBUTTON : id == (kMouse | 4) ? VK_XBUTTON1 : VK_XBUTTON2;
  return MapVirtualKeyW((id & 0xFF) | ((id & 0xE000) ? 0xE000 : 0), MAPVK_VSC_TO_VK_EX);
}

/** Começa ou para de receber o mouse (só a thread da janela chama). */
void WatchMouse(bool on) {
  RAWINPUTDEVICE mouse = {};
  mouse.usUsagePage = 0x01;  // controles genéricos
  mouse.usUsage = 0x02;      // mouse
  mouse.dwFlags = on ? RIDEV_INPUTSINK : RIDEV_REMOVE;
  mouse.hwndTarget = on ? g_window : nullptr;
  if (!RegisterRawInputDevices(&mouse, 1, sizeof(mouse))) {
    fprintf(stderr, "erro: RegisterRawInputDevices do mouse (%lu)\n", GetLastError());
  }
}

/** Vigia o mouse só se algum atalho usa um botão dele. Chamar com `g_lock`. */
void UpdateMouse() {
  bool wanted = false;
  for (const auto& [action, bind] : g_binds) {
    for (const auto& key : bind.keys) {
      for (KeyId id : key) wanted = wanted || IsMouse(id);
    }
  }
  if (wanted == g_mouseAsked) return;
  g_mouseAsked = wanted;
  PostMessageW(g_window, kWatchMouse, wanted ? 1 : 0, 0);
}

/**
 * Se o Windows perdeu um "soltou" (travar a tela com Win+L, Ctrl+Alt+Del...), a tecla ficaria presa como apertada
 * e o atalho dela nunca mais dispararia. De tempos em tempos, tira as que o sistema diz que já estão soltas.
 */
void Prune() {
  std::lock_guard<std::mutex> guard(g_lock);
  DWORD now = GetTickCount();
  bool changed = false;
  for (auto it = g_down.begin(); it != g_down.end();) {
    UINT vk = VirtualKey(it->first);
    bool pressed = vk == 0 || (GetAsyncKeyState(static_cast<int>(vk)) & 0x8000) != 0;
    if (!pressed && now - it->second > kPruneGraceMs) {
      it = g_down.erase(it);
      changed = true;
    } else {
      ++it;
    }
  }
  if (changed) Evaluate(false);
}

LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
  switch (message) {
    case WM_INPUT: {
      alignas(RAWINPUT) BYTE buffer[1024];
      UINT size = sizeof(buffer);
      UINT read = GetRawInputData(reinterpret_cast<HRAWINPUT>(lParam), RID_INPUT, buffer, &size, sizeof(RAWINPUTHEADER));
      if (read != static_cast<UINT>(-1) && read >= sizeof(RAWINPUTHEADER)) {
        const RAWINPUT* input = reinterpret_cast<const RAWINPUT*>(buffer);
        if (input->header.dwType == RIM_TYPEKEYBOARD) OnKey(input->data.keyboard);
        if (input->header.dwType == RIM_TYPEMOUSE) OnMouse(input->data.mouse);
      }
      return DefWindowProcW(window, message, wParam, lParam);  // o Windows pede que se chame para limpar a fila
    }
    case kWatchMouse:
      WatchMouse(wParam != 0);
      return 0;
    case WM_TIMER:
      if (wParam == kPruneTimer) Prune();
      return 0;
    case WM_CLOSE:
      DestroyWindow(window);
      return 0;
    case WM_DESTROY:
      PostQuitMessage(0);
      return 0;
    default:
      return DefWindowProcW(window, message, wParam, lParam);
  }
}

void HandleLine(const std::string& line) {
  std::stringstream words(line);
  std::string command;
  words >> command;
  std::lock_guard<std::mutex> guard(g_lock);
  if (command == "clear") {
    g_binds.clear();
    UpdateMouse();
  } else if (command == "set") {
    std::string action, combo;
    words >> action >> combo;
    if (action.empty() || action.size() > 32) return;
    Bind bind;
    if (combo.empty() || !ParseCombo(combo, &bind)) {
      g_binds.erase(action);
      UpdateMouse();
      return;
    }
    g_binds[action] = bind;
    UpdateMouse();
    Evaluate(false);  // o que já estiver apertado agora não dispara; só o próximo aperto
  }
}

/** Lê as ordens do Coreto até a entrada fechar. */
DWORD WINAPI ReadCommands(LPVOID) {
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  std::string pending;
  char chunk[256];
  DWORD read = 0;
  while (ReadFile(in, chunk, sizeof(chunk), &read, nullptr) && read > 0) {
    pending.append(chunk, read);
    size_t newline;
    while ((newline = pending.find('\n')) != std::string::npos) {
      std::string line = pending.substr(0, newline);
      pending.erase(0, newline + 1);
      if (!line.empty() && line.back() == '\r') line.pop_back();
      HandleLine(line);
    }
    if (pending.size() > 4096) pending.clear();
  }
  PostMessageW(g_window, WM_CLOSE, 0, 0);
  return 0;
}

}  // namespace

int main() {
  _setmode(_fileno(stdout), _O_BINARY);
  HINSTANCE instance = GetModuleHandleW(nullptr);
  WNDCLASSW windowClass = {};
  windowClass.lpfnWndProc = WindowProc;
  windowClass.hInstance = instance;
  windowClass.lpszClassName = L"CoretoKeys";
  if (!RegisterClassW(&windowClass)) {
    fprintf(stderr, "erro: RegisterClass (%lu)\n", GetLastError());
    return 2;
  }
  // Janela só para receber mensagens: não aparece em lugar nenhum.
  g_window = CreateWindowExW(0, windowClass.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, instance, nullptr);
  if (!g_window) {
    fprintf(stderr, "erro: CreateWindow (%lu)\n", GetLastError());
    return 2;
  }
  RAWINPUTDEVICE keyboard = {};
  keyboard.usUsagePage = 0x01;  // controles genéricos
  keyboard.usUsage = 0x06;      // teclado
  keyboard.dwFlags = RIDEV_INPUTSINK;  // recebe também sem foco; sem RIDEV_NOLEGACY: as teclas seguem para o programa em foco
  keyboard.hwndTarget = g_window;
  if (!RegisterRawInputDevices(&keyboard, 1, sizeof(keyboard))) {
    fprintf(stderr, "erro: RegisterRawInputDevices (%lu)\n", GetLastError());
    return 2;
  }
  SetTimer(g_window, kPruneTimer, kPruneMs, nullptr);
  HANDLE reader = CreateThread(nullptr, 0, ReadCommands, nullptr, 0, nullptr);
  if (!reader) {
    fprintf(stderr, "erro: CreateThread (%lu)\n", GetLastError());
    return 2;
  }
  CloseHandle(reader);
  Say("ready");

  MSG message;
  while (GetMessageW(&message, nullptr, 0, 0) > 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
  return 0;
}
