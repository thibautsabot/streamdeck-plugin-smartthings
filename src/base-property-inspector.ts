import {
  SDOnPiEvent,
  StreamDeckPropertyInspectorHandler,
  DidReceiveSettingsEvent,
} from 'streamdeck-typescript'
import { isGlobalSettingsSet, addSelectOption, SelectElement } from './utils/index'
import { GlobalSettingsInterface } from './utils/interface'
import { SmartThingsOAuthClient } from './utils/oauth-client'
import { PluginTokenClient, TokenRequestError } from './utils/pi-token-client'
import { PanelCredentials } from './utils/plugin-token'
import { ApiError } from './utils/index'
import { installCrashLogging, installLogForwarding, PLUGIN_VERSION } from './utils/logger'
import { SettingsWatcher } from './utils/settings-watcher'

export abstract class BasePropertyInspector<TSettings> extends StreamDeckPropertyInspectorHandler {
  protected selectOptions?: SelectElement[]
  protected selectedOptionId = ''
  protected oauthClient?: SmartThingsOAuthClient
  protected oauthState?: { codeVerifier: string; state: string }
  protected isAuthenticating = false
  protected settingsWatcher = new SettingsWatcher()
  // Tokens are only ever refreshed by the plugin: the panel asks it through messages
  protected tokenClient = new PluginTokenClient((message) => this.sendToPlugin(message))

  constructor() {
    super()

    // Stream Deck only keeps what goes through logMessage, so mirror console there
    installLogForwarding((message) => this.logMessage(message), 'pi')
    installCrashLogging(window)
    console.log(`Property inspector starting, version ${PLUGIN_VERSION}`)
  }

  @SDOnPiEvent('documentLoaded')
  onDocumentLoaded(): void {
    // Inject OAuth UI at the top of mainSettings
    this.injectOAuthUI()

    const oauthButton = document.getElementById('oauth_button') as HTMLButtonElement
    const submitCodeButton = document.getElementById('submit_code_button') as HTMLButtonElement
    const signOutButton = document.getElementById('sign_out_button') as HTMLButtonElement
    const select = document.getElementById('select_value') as HTMLSelectElement

    oauthButton?.addEventListener('click', this.onOAuthButtonPressed.bind(this))
    submitCodeButton?.addEventListener('click', this.onSubmitCodePressed.bind(this))
    signOutButton?.addEventListener('click', this.onSignOutButtonPressed.bind(this))
    select?.addEventListener('change', this.onSelectChanged.bind(this))

    addSelectOption({ select, element: { id: 'none', name: this.getDefaultOptionLabel() } })

    this.onDocumentLoadedExtended()
  }

  protected onDocumentLoadedExtended(): void {}

  private injectOAuthUI(): void {
    const mainSettings = document.getElementById('mainSettings')
    if (!mainSettings) return

    const oauthHTML = `
      <!-- Authentication Status (shown when authenticated) -->
      <div id="auth_status_banner" style="display: none;">
        <div class="auth-status">
          <span><span class="auth-status-icon">✓</span>Connected to SmartThings</span>
          <button class="sign-out-btn" id="sign_out_button">Sign Out</button>
        </div>
      </div>

      <!-- OAuth Setup Section (shown when not authenticated) -->
      <div id="oauth_section" style="display: none;">
        <div class="sdpi-item">
          <div class="sdpi-item-label">Client ID</div>
          <input class="sdpi-item-value" type="text" id="oauth_client_id" placeholder="Enter your SmartThings Client ID">
        </div>
        <div class="sdpi-item">
          <div class="sdpi-item-label">Client Secret</div>
          <input class="sdpi-item-value" type="password" id="oauth_client_secret" placeholder="Enter your Client Secret">
        </div>
        <div class="sdpi-item">
          <div class="sdpi-item-label">Step 1</div>
          <button class="sdpi-item-value" id="oauth_button">Open Authorization Page</button>
        </div>
        <div class="sdpi-item" id="code_input_section" style="display: none;">
          <div class="sdpi-item-label">Step 2</div>
          <input class="sdpi-item-value" type="text" id="oauth_code" placeholder="Paste authorization code here">
        </div>
        <div class="sdpi-item" id="submit_code_section" style="display: none;">
          <div class="sdpi-item-label">&nbsp;</div>
          <button class="sdpi-item-value" id="submit_code_button">Complete Authorization</button>
        </div>
      </div>
    `

    // Insert at the beginning of mainSettings
    mainSettings.insertAdjacentHTML('afterbegin', oauthHTML)
  }

  @SDOnPiEvent('sendToPropertyInspector')
  onPluginMessage(event: { payload?: unknown }): void {
    this.tokenClient.handleMessage(
      event?.payload as Parameters<PluginTokenClient['handleMessage']>[0],
    )
  }

  @SDOnPiEvent('globalSettingsAvailable')
  async propertyInspectorDidAppear(): Promise<void> {
    this.requestSettings()
    const globalSettings = this.settingsManager.getGlobalSettings<GlobalSettingsInterface>()
    this.settingsWatcher.record(globalSettings, `panel ${this.actionInfo?.action}`)

    const credentials = isGlobalSettingsSet(globalSettings)
      ? globalSettings
      : await this.askPluginForCredentials()

    if (!credentials) {
      // Neither Stream Deck nor the plugin has credentials: show the sign-in form
      console.warn('Panel shows the sign-in form: no credentials in Stream Deck nor the plugin')
      this.showUnauthenticatedUI()
      return
    }

    // User is authenticated - show status banner, hide OAuth form
    this.showAuthenticatedUI()

    // Pre-fill credentials (hidden) for re-authentication if needed
    const clientIdInput = document.getElementById('oauth_client_id') as HTMLInputElement
    const clientSecretInput = document.getElementById('oauth_client_secret') as HTMLInputElement
    if (clientIdInput) clientIdInput.value = credentials.oauthClientId
    if (clientSecretInput) clientSecretInput.value = credentials.oauthClientSecret

    // Show loading state
    this.setDropdownLoading(true)

    try {
      const elements = await this.withToken((accessToken) => this.fetchOptions(accessToken))
      this.selectOptions = elements
      this.setDropdownLoading(false)
      this.populateDropdown()
    } catch (error) {
      console.error('[PropertyInspector] Failed to fetch options:', error)
      this.setDropdownLoading(false)

      const revoked =
        (error instanceof TokenRequestError &&
          (error.reason === 'auth_revoked' || error.reason === 'not_configured')) ||
        (error as ApiError)?.status === 401

      // Only ask to sign in again when the session is really gone, not on a temporary failure
      if (revoked) {
        console.warn(
          `Panel asks to sign in again: ${error instanceof TokenRequestError ? error.reason : 'API 401'}`,
        )
        alert('Your session is no longer valid. Please sign in again.')
        this.showUnauthenticatedUI()
      }
    }
  }

  /**
   * Stream Deck sometimes gives the panel empty global settings while the plugin, which keeps its
   * own copy, is signed in and working. Ask the plugin before showing the sign-in form.
   */
  protected async askPluginForCredentials(): Promise<PanelCredentials | null> {
    console.warn('Panel received no credentials from Stream Deck: asking the plugin')
    try {
      const credentials = await this.tokenClient.requestCredentials()
      console.log(`Plugin answered: ${credentials ? 'credentials found' : 'no credentials'}`)
      return credentials
    } catch (error) {
      console.error('Could not get the credentials from the plugin:', error)
      return null
    }
  }

  /**
   * Get a valid access token from the plugin (it refreshes it if needed).
   * @param rejectedAccessToken token the API answered 401 for, forces a refresh
   */
  protected requestToken(rejectedAccessToken?: string): Promise<string> {
    return this.tokenClient.request(rejectedAccessToken)
  }

  /**
   * Run an API call with a token from the plugin. A 401 triggers one forced refresh and one retry.
   */
  protected async withToken<R>(call: (accessToken: string) => Promise<R>): Promise<R> {
    const accessToken = await this.requestToken()
    try {
      return await call(accessToken)
    } catch (error) {
      if ((error as ApiError)?.status !== 401) throw error
      const newToken = await this.requestToken(accessToken)
      return await call(newToken)
    }
  }

  protected async onOAuthButtonPressed() {
    if (this.isAuthenticating) return

    const clientId = (<HTMLInputElement>document.getElementById('oauth_client_id'))?.value
    const clientSecret = (<HTMLInputElement>document.getElementById('oauth_client_secret'))?.value

    if (!clientId || !clientSecret) {
      alert('Please enter both Client ID and Client Secret')
      return
    }

    try {
      console.log('[OAuth] Starting authorization, opening the browser')
      this.oauthClient = new SmartThingsOAuthClient(clientId, clientSecret)

      const { url: authUrl, codeVerifier, state } = await this.oauthClient.getAuthorizationUrl()
      this.oauthState = { codeVerifier, state }

      // Open in system browser: embedded PI webview breaks Google/social sign-in (popups, UA block)
      this.openUrl(authUrl)

      // Show the code input and submit button sections
      const codeInputSection = document.getElementById('code_input_section')
      const submitCodeSection = document.getElementById('submit_code_section')

      if (codeInputSection) codeInputSection.style.display = 'flex'
      if (submitCodeSection) submitCodeSection.style.display = 'flex'
    } catch (error) {
      console.error('[OAuth] Failed to get authorization URL:', error)
      alert(`Failed to start OAuth flow: ${error}`)
    }
  }

  protected async onSubmitCodePressed() {
    if (this.isAuthenticating) return

    const authCodeInput = document.getElementById('oauth_code') as HTMLInputElement
    const authCode = authCodeInput?.value?.trim()

    if (!authCode) {
      alert('Please paste the authorization code')
      return
    }

    if (!this.oauthClient || !this.oauthState) {
      alert('OAuth session expired. Please click "Open Authorization Page" again.')
      return
    }

    console.log('[OAuth] Exchanging the authorization code for tokens')
    this.isAuthenticating = true
    const submitButton = document.getElementById('submit_code_button') as HTMLButtonElement
    if (submitButton) submitButton.disabled = true

    try {
      const clientId = (<HTMLInputElement>document.getElementById('oauth_client_id'))?.value
      const clientSecret = (<HTMLInputElement>document.getElementById('oauth_client_secret'))?.value

      // Exchange code for tokens using PKCE verifier
      const tokens = await this.oauthClient.exchangeCodeForToken(
        authCode,
        this.oauthState.codeVerifier,
      )

      console.log('Sign-in completed, saving credentials')
      // Save OAuth credentials
      this.settingsManager.setGlobalSettings<GlobalSettingsInterface>({
        oauthTokens: tokens,
        oauthClientId: clientId,
        oauthClientSecret: clientSecret,
      })
      // The answer is logged by the settings watcher: it shows whether the save stuck
      this.requestGlobalSettings()

      // Show authenticated UI
      this.showAuthenticatedUI()

      // Fetch devices/scenes with new token
      this.setDropdownLoading(true)
      const elements = await this.fetchOptions(tokens.accessToken)
      this.selectOptions = elements
      this.setDropdownLoading(false)
      this.populateDropdown()
    } catch (error) {
      console.error('[OAuth] Token exchange failed:', error)
      alert(`Authentication failed: ${error}`)
      this.setDropdownLoading(false)

      // Reset UI to allow retry
      const submitButton = document.getElementById('submit_code_button') as HTMLButtonElement
      if (submitButton) submitButton.disabled = false
    } finally {
      this.isAuthenticating = false
    }
  }

  protected onSignOutButtonPressed() {
    if (!confirm('Are you sure you want to sign out? You will need to re-authorize.')) {
      return
    }

    console.warn('User clicked Sign Out: clearing global settings')
    // Warn the plugin first so it does not report this as lost settings
    this.settingsWatcher.expectClear()
    this.sendToPlugin({ event: 'expectSignOut' })
    // Clear OAuth credentials by setting to undefined
    // StreamDeck will handle this as clearing the settings
    this.settingsManager.setGlobalSettings(undefined)

    // Show unauthenticated UI
    this.showUnauthenticatedUI()

    // Clear device/scene selection
    this.selectOptions = []
    const select = document.getElementById('select_value') as HTMLSelectElement
    if (select) {
      select.length = 1 // Keep only the default "No device/scene" option
    }
  }

  protected showAuthenticatedUI() {
    const authBanner = document.getElementById('auth_status_banner')
    const oauthSection = document.getElementById('oauth_section')

    if (authBanner) authBanner.style.display = 'block'
    if (oauthSection) oauthSection.style.display = 'none'
  }

  protected showUnauthenticatedUI() {
    const authBanner = document.getElementById('auth_status_banner')
    const oauthSection = document.getElementById('oauth_section')

    if (authBanner) authBanner.style.display = 'none'
    if (oauthSection) oauthSection.style.display = 'block'
  }

  protected updateOAuthButtonState() {
    const oauthButton = document.getElementById('oauth_button') as HTMLButtonElement
    if (oauthButton) {
      oauthButton.disabled = this.isAuthenticating
      oauthButton.textContent = this.isAuthenticating ? 'Connecting...' : 'Connect to SmartThings'
    }
  }

  protected populateDropdown(): void {
    const select = document.getElementById('select_value') as HTMLSelectElement
    if (!select || !this.selectOptions) return

    select.length = 1

    this.selectOptions.forEach((element) => addSelectOption({ select, element }))

    // After populating, restore the selected option if we have one
    if (this.selectedOptionId) {
      this.selectOptionInDropdown(this.selectedOptionId)
    }
  }

  protected async onSelectChanged(e: Event) {
    const newSelection = (e.target as HTMLSelectElement).value
    this.selectedOptionId = newSelection === 'none' ? '' : newSelection
    this.saveSettings()
  }

  protected selectOptionInDropdown(id: string): void {
    const activeIndex = this.selectOptions?.findIndex((element) => element.id === id)
    const select = document.getElementById('select_value') as HTMLSelectElement
    if (select) {
      select.selectedIndex = activeIndex !== undefined && activeIndex >= 0 ? activeIndex + 1 : 0
    }
  }

  protected setDropdownLoading(isLoading: boolean): void {
    const select = document.getElementById('select_value') as HTMLSelectElement
    if (!select) return

    if (isLoading) {
      select.disabled = true
      // Keep the current selection visible during loading
      if (select.selectedIndex === 0 && this.selectedOptionId) {
        // If showing default option but we have a saved selection, keep it
        return
      }
      // Only show "Loading..." if no device is selected
      if (select.selectedIndex === 0) {
        const firstOption = select.options[0]
        if (firstOption) {
          firstOption.text = 'Loading...'
        }
      }
    } else {
      select.disabled = false
      // Restore default option text
      const firstOption = select.options[0]
      if (firstOption && firstOption.value === 'none') {
        firstOption.text = this.getDefaultOptionLabel()
      }
    }
  }

  protected abstract getDefaultOptionLabel(): string
  protected abstract fetchOptions(accessToken: string): Promise<SelectElement[]>
  protected abstract saveSettings(): void
  abstract onReceiveSettings(event: DidReceiveSettingsEvent<TSettings>): void
}
